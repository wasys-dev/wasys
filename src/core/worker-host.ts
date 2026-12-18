// SPDX-License-Identifier: MIT
// Host-side controller for running a kernel instance over a WorkerEndpoint.

import { isDiskSpec, isNetSpec } from "./devices-registry.ts";
import type { DiskState, SkippedDisk } from "./devices-registry.ts";
import type { DistroInfo } from "./distro.ts";
import type { KernelSnapshot } from "./kernel-snapshot.ts";
import { BootError } from "./load.ts";
import type { ProfileReport } from "@wasys-dev/unkernel/core/internals";
import type { SoundEvent, SoundFormat, SoundState } from "@wasys-dev/unkernel/core/internals";
import type { BootFailStage, CreateKernelOptions, Platform } from "./types.ts";
import type { DisplayMode, DisplaySize } from "./virtio-display.ts";
import type {
	FromWorker,
	WorkerBootProgress,
	WorkerBootSpec,
	WorkerEndpoint,
	WorkerExit,
	WorkerInstanceStats,
} from "./worker-protocol.ts";

/** Throws `BootError("support", ...)` if worker mode cannot run with these options on this platform. */
export function checkWorkerOptions(platform: Platform, opts: CreateKernelOptions): void {
	if (!(platform as { spawnWorker?: unknown }).spawnWorker) {
		throw new BootError("support", "createKernel({ worker: true }) is not supported on this platform");
	}
	const diskObjects = (opts.disks ?? []).map((d, i) => (isDiskSpec(d) ? -1 : i)).filter((i) => i >= 0);
	if (diskObjects.length > 0) {
		throw new BootError(
			"support",
			`createKernel({ worker: true }): disks[${diskObjects.join("], disks[")}] cannot cross to the worker; pass a DiskSpec`,
		);
	}
	const d = opts.distro;
	if (d !== undefined && typeof d !== "string" && !(d instanceof URL) && !isDiskSpec(d)) {
		throw new BootError(
			"support",
			`createKernel({ worker: true }): distro is a BlockDevice object, which cannot cross to the worker; pass a name, URL, or DiskSpec`,
		);
	}
	if (opts.net && !isNetSpec(opts.net)) {
		throw new BootError(
			"support",
			`createKernel({ worker: true }): net is a NetDevice/NetBackend object, which cannot cross to the worker; pass a NetSpec`,
		);
	}
}

export interface WorkerHostOptions {
	onOutput?: (bytes: Uint8Array) => void;
	onLog?: (msg: string) => void;
	onProgress?: (p: WorkerBootProgress) => void;
	onStats?: (stats: WorkerInstanceStats, disks: DiskState[]) => void;
	onDisplay?: (mode: DisplayMode | null) => void;
	onFrame?: (frame: { id: number; mode: DisplayMode | null; data: Uint8Array | null }) => void;
	onInputState?: (mask: number) => void;
	onSoundChunk?: (chunk: { seq: number; format: SoundFormat; data: Uint8Array }) => void;
	onSoundState?: (state: { state: SoundState; event: SoundEvent; n: number }) => void;
	onVsock?: (packets: Uint8Array[]) => void;
	onTunnel?: (packets: Uint8Array[]) => void;
	onDiskError?: (index: number, error: { name: string; message: string; stack?: string }) => void;
	onMessage?: (msg: FromWorker) => void;
}

export interface WorkerHostKernel {
	readonly cmdline: string;
	readonly memoryMiB: number;
	readonly memory64: boolean;
	readonly jspi: boolean;
	readonly distro?: DistroInfo;
	readonly skipped: SkippedDisk[];
	readonly exited: Promise<WorkerExit>;
	stats(): WorkerInstanceStats;
	disks(): DiskState[];
	onOutput(cb: (bytes: Uint8Array) => void): () => void;
	onLog(cb: (msg: string) => void): () => void;
	onStats(cb: (stats: WorkerInstanceStats, disks: DiskState[]) => void): () => void;
	write(data: Uint8Array | string): void;
	resize(cols: number, rows: number): void;
	sendEvdev(ops: number[]): void;
	setDisplaySize(size: DisplaySize, hotplug?: boolean): void;
	requestFrame(now?: boolean): Promise<{ mode: DisplayMode | null; data: Uint8Array | null }>;
	sendVsock(packets: Uint8Array[]): void;
	sendTunnel(packets: Uint8Array[]): void;
	diskOp(index: number, op: "detach" | "export"): Promise<unknown>;
	snapshot(opts?: { stop?: boolean; commit?: boolean; commitTimeoutMs?: number; hold?: boolean; dropCaches?: boolean }): Promise<KernelSnapshot | undefined>;
	profile(): Promise<ProfileReport | undefined>;
	sync(timeoutMs?: number): Promise<boolean>;
	stop(code?: number, reason?: string): void;
	abort(): void;
	terminate(): void;
}

export async function createWorkerHost(
	endpoint: WorkerEndpoint,
	spec: WorkerBootSpec,
	opts: WorkerHostOptions = {},
): Promise<WorkerHostKernel> {
	let jspi = false;
	let started = false;
	let settledExit = false;
	let currentStats: WorkerInstanceStats = { idles: 0, yields: 0, switches: 0 };
	let currentDisks: DiskState[] = [];
	let nextReqId = 1;

	const outputListeners = new Set<(bytes: Uint8Array) => void>();
	const logListeners = new Set<(msg: string) => void>();
	const statsListeners = new Set<(stats: WorkerInstanceStats, disks: DiskState[]) => void>();
	if (opts.onOutput) outputListeners.add(opts.onOutput);
	if (opts.onLog) logListeners.add(opts.onLog);
	if (opts.onStats) statsListeners.add(opts.onStats);

	const pendingSyncs = new Map<number, (ok: boolean) => void>();
	const pendingFrames = new Map<number, (res: { mode: DisplayMode | null; data: Uint8Array | null }) => void>();
	const pendingDisks = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();
	const pendingSnapshots = new Map<number, { resolve: (snap: KernelSnapshot | undefined) => void; reject: (err: Error) => void }>();
	const pendingProfiles = new Map<number, (report: ProfileReport | undefined) => void>();

	let resolveStart!: (kernel: WorkerHostKernel) => void;
	let rejectStart!: (err: unknown) => void;
	const startPromise = new Promise<WorkerHostKernel>((res, rej) => {
		resolveStart = res;
		rejectStart = rej;
	});

	let resolveExit!: (exit: WorkerExit) => void;
	const exited = new Promise<WorkerExit>((res) => {
		resolveExit = res;
	});

	const finishExit = (result: WorkerExit) => {
		if (settledExit) return;
		settledExit = true;
		for (const [, resolve] of pendingSyncs) resolve(false);
		pendingSyncs.clear();
		for (const [, resolve] of pendingFrames) resolve({ mode: null, data: null });
		pendingFrames.clear();
		for (const [, p] of pendingDisks) p.reject(new Error(result.reason || "worker exited"));
		pendingDisks.clear();
		for (const [, p] of pendingSnapshots) p.reject(new Error(result.reason || "worker exited"));
		pendingSnapshots.clear();
		for (const [, resolve] of pendingProfiles) resolve(undefined);
		pendingProfiles.clear();
		resolveExit(result);
	};

	const buildHandle = (msg: Extract<FromWorker, { t: "started" }>): WorkerHostKernel => {
		currentStats = msg.stats;
		currentDisks = msg.disks;
		return {
			cmdline: msg.cmdline,
			memoryMiB: msg.memoryMiB,
			memory64: msg.memory64,
			jspi,
			distro: msg.distro,
			skipped: msg.skipped,
			exited,
			stats: () => currentStats,
			disks: () => currentDisks,
			onOutput: (cb) => {
				outputListeners.add(cb);
				return () => outputListeners.delete(cb);
			},
			onLog: (cb) => {
				logListeners.add(cb);
				return () => logListeners.delete(cb);
			},
			onStats: (cb) => {
				statsListeners.add(cb);
				return () => statsListeners.delete(cb);
			},
			write: (data) => {
				endpoint.post({ t: "input", data });
			},
			resize: (cols, rows) => {
				endpoint.post({ t: "resize", cols, rows });
			},
			sendEvdev: (ops) => {
				endpoint.post({ t: "evdev", ops });
			},
			setDisplaySize: (size, hotplug) => {
				endpoint.post({ t: "display-size", size, hotplug });
			},
			requestFrame: (now) => {
				if (settledExit) return Promise.resolve({ mode: null, data: null });
				const id = nextReqId++;
				return new Promise((resolve) => {
					pendingFrames.set(id, resolve);
					endpoint.post({ t: "frame-want", id, now });
				});
			},
			sendVsock: (packets) => {
				endpoint.post({ t: "vsock", packets });
			},
			sendTunnel: (packets) => {
				endpoint.post({ t: "tunnel", packets });
			},
			diskOp: (index, op) => {
				if (settledExit) return Promise.reject(new Error("worker exited"));
				const id = nextReqId++;
				return new Promise((resolve, reject) => {
					pendingDisks.set(id, { resolve, reject });
					endpoint.post({ t: "disk", id, index, op });
				});
			},
			snapshot: (snapOpts = {}) => {
				if (settledExit) return Promise.reject(new Error("worker exited"));
				const id = nextReqId++;
				return new Promise((resolve, reject) => {
					pendingSnapshots.set(id, { resolve, reject });
					endpoint.post({ t: "snapshot", id, ...snapOpts });
				});
			},
			profile: () => {
				if (settledExit) return Promise.resolve(undefined);
				const id = nextReqId++;
				return new Promise((resolve) => {
					pendingProfiles.set(id, resolve);
					endpoint.post({ t: "profile", id });
				});
			},
			sync: (timeout) => {
				if (settledExit) return Promise.resolve(false);
				const id = nextReqId++;
				return new Promise<boolean>((resolve) => {
					pendingSyncs.set(id, resolve);
					endpoint.post({ t: "sync", id, timeout });
				});
			},
			stop: (code, reason) => {
				endpoint.post({ t: "stop", code, reason });
			},
			abort: () => {
				endpoint.post({ t: "abort" });
			},
			terminate: () => {
				endpoint.terminate();
				finishExit({ code: 1, reason: "terminated", kind: "stopped" });
			},
		};
	};

	endpoint.listen({
		message(msg) {
			opts.onMessage?.(msg);
			switch (msg.t) {
				case "ready":
					jspi = msg.jspi;
					endpoint.post({ t: "boot", spec });
					break;
				case "progress":
					opts.onProgress?.(msg.p);
					break;
				case "output":
					for (const cb of outputListeners) cb(msg.bytes);
					break;
				case "log":
					for (const cb of logListeners) cb(msg.msg);
					break;
				case "started":
					if (!started) {
						started = true;
						resolveStart(buildHandle(msg));
					}
					break;
				case "boot-error": {
					const err = new BootError((msg.stage as BootFailStage) || "boot", msg.message);
					if (!started) {
						started = true;
						rejectStart(err);
					}
					finishExit({ code: 1, reason: msg.message, kind: "error", error: err });
					break;
				}
				case "stats":
					currentStats = msg.stats;
					currentDisks = msg.disks;
					for (const cb of statsListeners) cb(msg.stats, msg.disks);
					break;
				case "display":
					opts.onDisplay?.(msg.mode);
					break;
				case "input-state":
					opts.onInputState?.(msg.mask);
					break;
				case "frame": {
					opts.onFrame?.(msg);
					const cb = pendingFrames.get(msg.id);
					if (cb) {
						pendingFrames.delete(msg.id);
						cb({ mode: msg.mode, data: msg.data });
					}
					break;
				}
				case "sound-chunk":
					opts.onSoundChunk?.(msg);
					break;
				case "sound-state":
					opts.onSoundState?.(msg);
					break;
				case "vsock":
					opts.onVsock?.(msg.packets);
					break;
				case "tunnel":
					opts.onTunnel?.(msg.packets);
					break;
				case "disk-error":
					opts.onDiskError?.(msg.index, msg.error);
					break;
				case "disk-result": {
					const p = pendingDisks.get(msg.id);
					if (p) {
						pendingDisks.delete(msg.id);
						if (msg.ok) p.resolve(msg.value);
						else p.reject(new Error(msg.error));
					}
					break;
				}
				case "snapshot-result": {
					const p = pendingSnapshots.get(msg.id);
					if (p) {
						pendingSnapshots.delete(msg.id);
						if (msg.ok) p.resolve(msg.snapshot);
						else p.reject(new Error(msg.error));
					}
					break;
				}
				case "profile-result": {
					const cb = pendingProfiles.get(msg.id);
					if (cb) {
						pendingProfiles.delete(msg.id);
						cb(msg.report);
					}
					break;
				}
				case "synced": {
					const cb = pendingSyncs.get(msg.id);
					if (cb) {
						pendingSyncs.delete(msg.id);
						cb(msg.ok);
					}
					break;
				}
				case "exit":
					currentStats = msg.stats;
					currentDisks = msg.disks;
					if (!started) {
						started = true;
						rejectStart(new BootError("boot", msg.result.reason || "worker exited before start"));
					}
					finishExit(msg.result);
					break;
			}
		},
		error(err) {
			const message = err instanceof Error ? err.message : String(err);
			if (!started) {
				started = true;
				rejectStart(new BootError("boot", message, err));
			}
			finishExit({ code: 1, reason: message, kind: "error", error: err });
		},
		exit() {
			if (!started) {
				started = true;
				rejectStart(new BootError("boot", "worker exited unexpectedly"));
			}
			finishExit({ code: 1, reason: "worker exited", kind: "stopped" });
		},
	});

	return startPromise;
}
