// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Messages between the thread that owns a WorkerKernel and the worker that runs the kernel.

import type { DiskSpec, DiskState, NetSpec, SkippedDisk } from "./devices-registry.ts";
import type { NetTunnelConfig } from "@wasys-dev/unkernel/core/internals";
import type { DistroInfo } from "./distro.ts";
import type { DisplayMode, DisplaySize } from "./virtio-display.ts";
import type { SoundEvent, SoundFormat, SoundState } from "@wasys-dev/unkernel/core/internals";
import type { CameraFormat } from "@wasys-dev/unkernel/core/internals";
import type { CameraCodec } from "@wasys-dev/unkernel/core/internals";
import type { ShmCall, ShmCallResult, ShmInfo, ShmPlace } from "@wasys-dev/unkernel/core/internals";
import type { SerialDown, SerialUp } from "@wasys-dev/unkernel/core/internals";
import type { BtDown, BtUp } from "@wasys-dev/unkernel/core/internals";
import type { UsbFromWorker, UsbToWorker } from "@wasys-dev/unkernel/core/internals";
import type { GpuInit, GpuReply, GpuRequest } from "@wasys-dev/unkernel/core/internals";
import type { KernelSnapshot } from "./kernel-snapshot.ts";
import type { ProfileOptions, ProfileReport } from "@wasys-dev/unkernel/core/internals";

export type FetchInit = RequestInit & { timeoutMs?: number; retries?: number };

export type WorkerSource = string | Uint8Array;
export type WorkerExitKind = "halt" | "panic" | "stopped" | "error";

export interface WorkerBootProgress {
	stage: string;
	loaded?: number;
	total?: number;
}

export interface WorkerInstanceStats {
	idles: number;
	yields: number;
	switches: number;
	[key: string]: unknown;
}

export interface WorkerBootSpec {
	kernel: WorkerSource | WebAssembly.Module;
	kernelFetch?: FetchInit;
	initrd: WorkerSource | null | undefined;
	cmdline?: string;
	memoryMiB: number;
	memoryFallbackMiB?: number[];
	memory64?: boolean;
	zram?: boolean | number;
	zswap?: boolean | number;
	jit?: boolean;
	aslr?: boolean;
	cpus?: number;
	consoleSize?: { cols: number; rows: number };
	disks?: DiskSpec[];
	distro?: DiskSpec;
	net?: NetSpec;
	netTunnel?: NetTunnelConfig;
	statsIntervalMs: number;
	compileMs?: number;
	display?: boolean | DisplaySize;
	sound?: false | { rate?: number; chunks: boolean; ring?: SharedArrayBuffer };
	soundIn?: false | { ring?: SharedArrayBuffer };
	camera?: false | { frames?: SharedArrayBuffer; compressed?: CameraCodec[]; chunks?: SharedArrayBuffer };
	vsock?: boolean;
	shm?: boolean;
	serial?: number;
	bluetooth?: boolean;
	usb?: number;
	gpu?: boolean | "virgl";
	shared?: SharedArrayBuffer;
	console?: SharedArrayBuffer;
	restore?: KernelSnapshot;
	vsockKeep?: string[];
	profile?: ProfileOptions;
}

export const EVDEV_OP = {
	key: 0,
	button: 1,
	move: 2,
	wheel: 3,
	moveTo: 4,
	tabletButton: 5,
	tabletWheel: 6,
	releaseAll: 7,
} as const;

export interface WorkerExit {
	code: number;
	reason: string;
	kind: WorkerExitKind;
	error?: unknown;
}

export type ToWorker =
	| { t: "boot"; spec: WorkerBootSpec }
	| { t: "input"; data: Uint8Array | string }
	| { t: "resize"; cols: number; rows: number }
	| { t: "sync"; id: number; timeout?: number }
	| { t: "stop"; code?: number; reason?: string }
	| { t: "abort" }
	| { t: "disk"; id: number; index: number; op: "detach" | "export" }
	| { t: "evdev"; ops: number[] }
	| { t: "display-size"; size: DisplaySize; hotplug?: boolean }
	| { t: "frame-want"; id: number; buf?: ArrayBuffer; now?: boolean }
	| { t: "sound-queued"; seq: number; frames: number; at: number }
	| { t: "sound-in-pcm"; data: Float32Array; rate: number }
	| { t: "camera-frame"; gen: number; data: Uint8Array; id?: Uint8Array }
	| { t: "camera-chunk"; gen: number; data: Uint8Array; key: boolean; at: number }
	| { t: "kick" }
	| { t: "vsock"; packets: Uint8Array[] }
	| { t: "tunnel"; packets: Uint8Array[] }
	| { t: "tunnel-config"; config: NetTunnelConfig }
	| { t: "shm"; rid: number; call: ShmCall }
	| { t: "serial"; ops: SerialUp[] }
	| { t: "bt"; ops: BtUp[] }
	| { t: "usb"; m: UsbToWorker }
	| { t: "gpu-init"; init?: GpuInit; error?: string }
	| { t: "gpu-reply"; rid: number; reply: GpuReply }
	| { t: "snapshot"; id: number; stop?: boolean; commit?: boolean; commitTimeoutMs?: number; hold?: boolean; dropCaches?: boolean }
	| { t: "snapshot-commit"; id: number; ok: boolean; error?: string }
	| { t: "snapshot-release"; id: number; stop: boolean }
	| { t: "profile"; id: number };

export type FromWorker =
	| { t: "ready"; jspi: boolean }
	| { t: "output"; bytes: Uint8Array }
	| { t: "log"; msg: string }
	| { t: "progress"; p: WorkerBootProgress }
	| { t: "started"; cmdline: string; memoryMiB: number; memory64: boolean; stats: WorkerInstanceStats; disks: DiskState[]; skipped: SkippedDisk[]; distro?: DistroInfo }
	| { t: "boot-error"; stage: string; message: string }
	| { t: "stats"; stats: WorkerInstanceStats; disks: DiskState[] }
	| { t: "synced"; id: number; ok: boolean }
	| { t: "disk-error"; index: number; error: { name: string; message: string; stack?: string } }
	| { t: "disk-result"; id: number; ok: true; value?: unknown }
	| { t: "disk-result"; id: number; ok: false; error: string }
	| { t: "display"; mode: DisplayMode | null }
	| { t: "input-state"; mask: number }
	| { t: "frame"; id: number; mode: DisplayMode | null; data: Uint8Array | null }
	| { t: "frame-buffer"; buffer: SharedArrayBuffer | null; cap: number }
	| { t: "frame-ready"; id: number; mode: DisplayMode | null }
	| { t: "sound-state"; state: SoundState; event: SoundEvent; n: number }
	| { t: "sound-chunk"; seq: number; format: SoundFormat; data: Uint8Array }
	| { t: "sound-wake" }
	| { t: "sound-in-state"; state: SoundState; event: SoundEvent }
	| { t: "camera-state"; format: CameraFormat | null; gen: number }
	| { t: "camera-key"; gen: number }
	| { t: "camera-controls"; format: CameraFormat; gen: number }
	| { t: "vsock"; packets: Uint8Array[] }
	| { t: "tunnel"; packets: Uint8Array[] }
	| { t: "tunnel-reset" }
	| { t: "gpu"; req: GpuRequest; rid?: number }
	| { t: "gpu-start" }
	| { t: "gpu-reset" }
	| { t: "vsock-ready"; guestCid: number; rxMax: number }
	| { t: "serial"; ops: SerialDown[] }
	| { t: "bt"; ops: BtDown[] }
	| { t: "usb"; m: UsbFromWorker }
	| { t: "shm-result"; rid: number; ok: true; value: ShmCallResult; place?: ShmPlace }
	| { t: "shm-result"; rid: number; ok: false; code: string; message: string }
	| { t: "shm-read"; seq: number; ok: true; data: Uint8Array }
	| { t: "shm-read"; seq: number; ok: false; code: string; message: string }
	| { t: "shm-share"; memory: SharedArrayBuffer; table: SharedArrayBuffer }
	| { t: "shm-attach"; info: ShmInfo }
	| { t: "shm-detach"; id: number }
	| { t: "snapshot-held"; id: number; snapshot: KernelSnapshot; vsockIn: number }
	| { t: "snapshot-result"; id: number; ok: true; snapshot?: KernelSnapshot }
	| { t: "snapshot-result"; id: number; ok: false; error: string; commitFailed?: boolean; timedOut?: boolean }
	| { t: "profile-result"; id: number; report?: ProfileReport }
	| { t: "exit"; result: WorkerExit; stats: WorkerInstanceStats; disks: DiskState[]; profile?: ProfileReport };

export interface WorkerPort {
	post(msg: FromWorker, transfer?: ArrayBuffer[]): void;
	listen(handler: (msg: ToWorker) => void): void;
}

export interface WorkerEndpoint {
	post(msg: ToWorker, transfer?: ArrayBuffer[]): void;
	listen(handlers: {
		message(msg: FromWorker): void;
		error(err: unknown): void;
		exit(): void;
	}): void;
	terminate(): void;
}
