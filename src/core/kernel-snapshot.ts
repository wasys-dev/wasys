// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Machine snapshots: what Kernel.snapshot() returns and KernelConfig.restore
// takes, and a compact byte encoding of it.

import type { BlockDevice, DiskSnapshotState } from "./block.ts";
import type { CameraSnapshot } from "@wasys-dev/unkernel/core/internals";
import type { DisplaySnapshot } from "./virtio-display.ts";
import type { InputSnapshot } from "./virtio-input.ts";
import type { ShmSnapshot } from "@wasys-dev/unkernel/core/internals";
import type { SerialSnapshot } from "@wasys-dev/unkernel/core/internals";
import type { BluetoothSnapshot } from "@wasys-dev/unkernel/core/internals";
import type { UsbSnapshot } from "@wasys-dev/unkernel/core/internals";
import type { SoundSnapshot } from "@wasys-dev/unkernel/core/internals";
import type { TtySessionSnapshot } from "@wasys-dev/unkernel/core/internals";
import type { VirtioTransportSnapshot } from "@wasys-dev/unkernel/core/internals";
import type { VsockSnapshot } from "./vsock-protocol.ts";
import { MAX_CPUS } from "./cpu.ts";
import { hasSimd } from "@wasys-dev/unkernel/core/internals";
import { isZeroBytes } from "@wasys-dev/unkernel/core/internals";

/**
 * The host side of each device the machine had. A key is present when the
 * device was configured; its value is null if the kernel had not started
 * its driver yet (it then starts it after the restore, as at boot).
 */
export interface DeviceSnapshots {
	display?: DisplaySnapshot | null;
	input?: InputSnapshot | null;
	sound?: SoundSnapshot | null;
	soundIn?: SoundSnapshot | null;
	camera?: CameraSnapshot | null;
	vsock?: VsockSnapshot | null;
	shm?: ShmSnapshot | null;
	network?: { mac: number[] } | null;
	gpu?: { transport: VirtioTransportSnapshot[] } | null;
	serial?: SerialSnapshot | null;
	bluetooth?: BluetoothSnapshot | null;
	usb?: UsbSnapshot | null;
}

/** The devices of DeviceSnapshots that a restore must find configured, or not, as saved. */
export type DeviceKind = "display" | "sound" | "soundIn" | "camera" | "vsock" | "shm" | "network" | "gpu";
const DEVICE_KINDS: readonly DeviceKind[] = ["display", "sound", "soundIn", "camera", "vsock", "shm", "network", "gpu"];

/** A saved machine (Kernel.snapshot()). */
export interface KernelSnapshot {
	version: 1;
	fingerprint: string;
	cpus?: number;
	memory64: boolean;
	memory: Uint8Array;
	freeBytes?: number;
	monotonicMs: number;
	consoleSize: number;
	input: Uint8Array;
	disks: DiskSnapshotState[];
	devices: DeviceSnapshots;
	ttys?: TtySessionSnapshot[];
}

export interface SnapshotOptions {
	stop?: boolean;
	commit?: (snapshot: KernelSnapshot, signal: AbortSignal) => unknown;
	commitTimeoutMs?: number;
	hold?: (snapshot: KernelSnapshot, signal: AbortSignal) => SnapshotHoldDecision | PromiseLike<SnapshotHoldDecision>;
	dropCaches?: boolean;
}

export type SnapshotHoldDecision = "stop" | "continue";

export const HOLD_CLOCK_LAG_MS = 1000;
export const SNAPSHOT_COMMIT_TIMEOUT_MS = 30000;

export class SnapshotCommitError extends Error {
	readonly timedOut: boolean;

	constructor(message: string, opts: { timedOut?: boolean; cause?: unknown } = {}) {
		super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
		this.name = "SnapshotCommitError";
		this.timedOut = !!opts.timedOut;
	}
}

export function awakeTimeout(fn: () => void, ms: number, step = 1000): () => void {
	let left = ms;
	let last = performance.now();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const tick = () => {
		const now = performance.now();
		left -= Math.min(now - last, 2 * step);
		last = now;
		if (left <= 0) fn();
		else timer = setTimeout(tick, Math.min(step, left));
	};
	timer = setTimeout(tick, Math.min(step, ms));
	return () => clearTimeout(timer);
}

export function snapshotDeviceMismatch(
	saved: DeviceSnapshots,
	present: Record<DeviceKind, boolean>,
	mac?: Uint8Array,
): string | null {
	for (const kind of DEVICE_KINDS) {
		const had = kind in saved && saved[kind] !== undefined;
		if (had && !present[kind]) return `the snapshot has a ${kind} device, which this machine is not given`;
		if (!had && present[kind]) return `the snapshot has no ${kind} device, but this machine is given one`;
	}
	const m = saved.network?.mac;
	if (m && mac && (m.length !== mac.length || m.some((b, i) => b !== mac[i])))
		return "the network device has another MAC than in the snapshot";
	return null;
}

export function snapshotCpuMismatch(saved: KernelSnapshot, cpus: number): string | null {
	const had = Math.min(saved.cpus ?? 1, MAX_CPUS);
	const clamped = Math.min(cpus, MAX_CPUS);
	if (had === clamped) return null;
	return `the snapshot has ${had} CPU${had === 1 ? "" : "s"}, this machine has ${clamped}`;
}

const diskName = (i: number) => `wd${String.fromCharCode(97 + i)}`;

export function snapshotDiskMismatch(saved: DiskSnapshotState[], disks: BlockDevice[]): string | null {
	for (let i = 0; i < Math.max(saved.length, disks.length); i++) {
		const s = saved[i];
		const d = disks[i];
		if (!d) return `disk ${diskName(i)} (${s!.name}) is missing: the snapshot has ${saved.length} disk(s), ${disks.length} given`;
		if (!s) return `disk ${diskName(i)} was not in the snapshot: it has ${saved.length} disk(s), ${disks.length} given`;
		if (typeof d.snapshotState !== "function")
			return `disk ${diskName(i)} cannot be checked against the snapshot (no snapshotState)`;
		let now: DiskSnapshotState;
		try {
			now = d.snapshotState();
		} catch (e) {
			return `disk ${diskName(i)}: ${(e as Error).message}`;
		}
		if (now.identity !== s.identity)
			return `disk ${diskName(i)} (${now.name}) is not the disk of the snapshot (${s.name})`;
		if (now.gen !== s.gen)
			return `disk ${diskName(i)} (${now.name}) was written after the snapshot (generation ${now.gen}, the snapshot has ${s.gen})`;
		if ((now.stamp ?? "") !== (s.stamp ?? "")) return stampMismatch(`disk ${diskName(i)} (${now.name})`, s, now);
	}
	return null;
}

function stampMismatch(disk: string, s: DiskSnapshotState, now: DiskSnapshotState): string {
	const was = /^sha256=(.*)$/.exec(s.stamp ?? "")?.[1];
	const is = /^sha256=(.*)$/.exec(now.stamp ?? "")?.[1];
	if (was && is) return `${disk} was given the SHA-256 ${is}, the snapshot's image has ${was}`;
	if (was) return `${disk}: the snapshot knows this image by its SHA-256 (${was}): give that as the distro's sha256`;
	if (is)
		return `${disk} was given a SHA-256, but the snapshot knows this image by its source (${s.stamp ?? "-"}): restore without sha256`;
	const changed = `${disk} was changed by another program after the snapshot (${s.stamp ?? "-"}, now ${now.stamp ?? "-"})`;
	return s.identity.startsWith("distro ")
		? `${changed}, or it is the same image from another file or URL (a snapshot taken with the image's sha256 restores from any copy)`
		: changed;
}

const PAGE = 4096;
const CHUNK = 65536;

const usedChunks = new WeakMap<Uint8Array, Uint8Array>();

function usedOf(mem: Uint8Array): Uint8Array | undefined {
	const used = usedChunks.get(mem);
	return used && used.length === Math.ceil(mem.byteLength / CHUNK) ? used : undefined;
}

export const SHARED_SNAPSHOT_BYTES = 2 ** 31;

export function newSnapshotMemory(bytes: number): Uint8Array {
	if (bytes >= SHARED_SNAPSHOT_BYTES && typeof SharedArrayBuffer === "function") {
		const SabCtor = SharedArrayBuffer as unknown as new (
			len: number,
			opts?: { maxByteLength?: number },
		) => SharedArrayBuffer;
		return new Uint8Array(new SabCtor(bytes, { maxByteLength: bytes }), 0, bytes);
	}
	return new Uint8Array(bytes);
}

export function snapshotTransfer(m: Uint8Array): ArrayBuffer[] {
	return m.buffer instanceof ArrayBuffer ? [m.buffer] : [];
}

export function sentSnapshot(s: KernelSnapshot): KernelSnapshot {
	const used = usedOf(s.memory);
	return used ? ({ ...s, usedChunks: used } as KernelSnapshot) : s;
}

export function copySnapshotMemory(
	mem: Uint8Array,
	free: Uint8Array | null,
	bits: number,
): { memory: Uint8Array; freeBytes: number } {
	const out = newSnapshotMemory(mem.byteLength);
	if (!free || !bits) {
		out.set(mem);
		return { memory: out, freeBytes: 0 };
	}
	const used = new Uint8Array(Math.ceil(mem.byteLength / CHUNK));
	const pages = Math.min(bits, Math.floor(mem.byteLength / PAGE), free.length * 8);
	let runStart = -1;
	let skipped = 0;
	const flush = (end: number) => {
		if (runStart >= 0) {
			out.set(mem.subarray(runStart * PAGE, end * PAGE), runStart * PAGE);
			used.fill(1, Math.floor((runStart * PAGE) / CHUNK), Math.ceil((end * PAGE) / CHUNK));
		}
		runStart = -1;
	};
	for (let p = 0; p < pages; ) {
		const b = free[p >> 3]!;
		if ((p & 7) === 0 && p + 8 <= pages && (b === 0 || b === 0xff)) {
			if (b === 0) {
				if (runStart < 0) runStart = p;
			} else {
				flush(p);
				skipped += 8;
			}
			p += 8;
			continue;
		}
		if (b & (1 << (p & 7))) {
			flush(p);
			skipped++;
		} else if (runStart < 0) {
			runStart = p;
		}
		p++;
	}
	flush(pages);
	if (pages * PAGE < mem.byteLength) {
		out.set(mem.subarray(pages * PAGE), pages * PAGE);
		used.fill(1, Math.floor((pages * PAGE) / CHUNK));
	}
	usedChunks.set(out, used);
	return { memory: out, freeBytes: skipped * PAGE };
}

const MAGIC = "KWSNAP1\n";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function isZeroChunk(mem: Uint8Array, off: number): boolean {
	const words = new Int32Array(mem.buffer, mem.byteOffset + off, CHUNK / 4);
	for (let i = 0; i < words.length; i += 8)
		if (words[i]! | words[i + 1]! | words[i + 2]! | words[i + 3]! | words[i + 4]! | words[i + 5]! | words[i + 6]! | words[i + 7]!)
			return false;
	return true;
}

function isZeroUnindexedChunk(mem: Uint8Array, off: number): boolean {
	return isZeroBytes(mem, off, CHUNK);
}

export function receivedSnapshot(s: KernelSnapshot): KernelSnapshot {
	const { usedChunks: used, ...rest } = s as KernelSnapshot & { usedChunks?: Uint8Array };
	const m = s.memory;
	const memory = m.byteLength === 0 && m.buffer.byteLength > 0 ? new Uint8Array(m.buffer) : m;
	if (used instanceof Uint8Array) usedChunks.set(memory, used);
	return memory === m && used === undefined ? s : { ...rest, memory };
}

export function restoreSnapshotMemory(dst: Uint8Array, src: Uint8Array, dstUsedEnd = dst.byteLength): void {
	if (dst.byteLength !== src.byteLength || src.byteLength % CHUNK || src.byteOffset % 4 || dst.byteOffset % 4) {
		dst.set(src);
		return;
	}
	const known = usedOf(src);
	const isZero = !known && hasSimd() ? isZeroUnindexedChunk : isZeroChunk;
	const used = new Uint8Array(src.byteLength / CHUNK);
	let runStart = -1;
	const flush = (end: number) => {
		if (runStart >= 0) dst.set(src.subarray(runStart, end), runStart);
		runStart = -1;
	};
	for (let off = 0, c = 0; off < src.byteLength; off += CHUNK, c++) {
		if ((!known || known[c]) && !isZero(src, off)) {
			if (runStart < 0) runStart = off;
			used[c] = 1;
			continue;
		}
		flush(off);
		if (off < dstUsedEnd && !isZeroChunk(dst, off)) dst.fill(0, off, off + CHUNK);
	}
	flush(src.byteLength);
	usedChunks.set(dst, used);
}

export function encodeKernelSnapshot(s: KernelSnapshot): Uint8Array {
	const mem = s.memory;
	if (mem.byteLength % CHUNK || mem.byteOffset % 4) throw new Error("snapshot memory must be whole 64 KiB pages");
	const chunks: number[] = [];
	const known = usedOf(mem);
	const isZero = !known && hasSimd() ? isZeroUnindexedChunk : isZeroChunk;
	for (let off = 0, c = 0; off < mem.byteLength; off += CHUNK, c++) if ((!known || known[c]) && !isZero(mem, off)) chunks.push(c);
	const header = encoder.encode(
		JSON.stringify({
			version: s.version,
			fingerprint: s.fingerprint,
			cpus: s.cpus ?? 1,
			memory64: s.memory64,
			memoryBytes: mem.byteLength,
			freeBytes: s.freeBytes ?? 0,
			monotonicMs: s.monotonicMs,
			consoleSize: s.consoleSize,
			inputBytes: s.input.length,
			chunks: chunks.length,
			disks: s.disks,
			devices: s.devices,
			...(s.ttys?.length ? { ttys: s.ttys } : {}),
		}),
	);
	const out = new Uint8Array(MAGIC.length + 4 + header.length + s.input.length + chunks.length * (4 + CHUNK));
	const dv = new DataView(out.buffer);
	let p = 0;
	out.set(encoder.encode(MAGIC), p);
	p += MAGIC.length;
	dv.setUint32(p, header.length, true);
	p += 4;
	out.set(header, p);
	p += header.length;
	out.set(s.input, p);
	p += s.input.length;
	for (const c of chunks) {
		dv.setUint32(p, c, true);
		out.set(mem.subarray(c * CHUNK, (c + 1) * CHUNK), p + 4);
		p += 4 + CHUNK;
	}
	return out;
}

export function decodeKernelSnapshot(bytes: Uint8Array): KernelSnapshot {
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (decoder.decode(bytes.subarray(0, MAGIC.length)) !== MAGIC) throw new Error("not an unkernel snapshot");
	let p = MAGIC.length;
	const hlen = dv.getUint32(p, true);
	p += 4;
	const h = JSON.parse(decoder.decode(bytes.subarray(p, p + hlen)));
	p += hlen;
	if (h.version !== 1) throw new Error(`unsupported snapshot version ${h.version}`);
	const input = bytes.slice(p, p + h.inputBytes);
	p += h.inputBytes;
	const memory = newSnapshotMemory(h.memoryBytes);
	const used = new Uint8Array(Math.ceil(h.memoryBytes / CHUNK));
	for (let i = 0; i < h.chunks; i++) {
		const c = dv.getUint32(p, true);
		memory.set(bytes.subarray(p + 4, p + 4 + CHUNK), c * CHUNK);
		used[c] = 1;
		p += 4 + CHUNK;
	}
	usedChunks.set(memory, used);
	const ttys = Array.isArray(h.ttys) ? (h.ttys as TtySessionSnapshot[]).filter((t) => t && typeof t.id === "string") : [];
	return {
		version: 1,
		fingerprint: h.fingerprint,
		cpus: Number.isInteger(h.cpus) && h.cpus > 1 ? h.cpus : 1,
		memory64: h.memory64,
		memory,
		freeBytes: h.freeBytes ?? 0,
		monotonicMs: h.monotonicMs,
		consoleSize: h.consoleSize,
		input,
		disks: Array.isArray(h.disks) ? h.disks : [],
		devices: h.devices && typeof h.devices === "object" ? h.devices : {},
		...(ttys.length ? { ttys } : {}),
	};
}

export const encodeSnapshot = encodeKernelSnapshot;
export const decodeSnapshot = decodeKernelSnapshot;
