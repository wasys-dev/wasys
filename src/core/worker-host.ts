// SPDX-License-Identifier: MIT
// Host-side controller for running a kernel instance over a WorkerEndpoint.

import type { BootFailStage } from "./types.ts";
import type { DiskState, SkippedDisk } from "./devices-registry.ts";
import type { DistroInfo } from "./distro.ts";
import { BootError } from "./load.ts";
import type {
	FromWorker,
	WorkerBootProgress,
	WorkerBootSpec,
	WorkerEndpoint,
	WorkerExit,
	WorkerInstanceStats,
} from "./worker-protocol.ts";

export interface WorkerHostOptions {
	onOutput?: (bytes: Uint8Array) => void;
	onLog?: (msg: string) => void;
	onProgress?: (p: WorkerBootProgress) => void;
	onStats?: (stats: WorkerInstanceStats, disks: DiskState[]) => void;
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
	let nextSyncId = 1;

	const outputListeners = new Set<(bytes: Uint8Array) => void>();
	const logListeners = new Set<(msg: string) => void>();
	const statsListeners = new Set<(stats: WorkerInstanceStats, disks: DiskState[]) => void>();
	if (opts.onOutput) outputListeners.add(opts.onOutput);
	if (opts.onLog) logListeners.add(opts.onLog);
	if (opts.onStats) statsListeners.add(opts.onStats);

	const pendingSyncs = new Map<number, (ok: boolean) => void>();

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
		for (const [, resolve] of pendingSyncs) {
			resolve(false);
		}
		pendingSyncs.clear();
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
			sync: (timeout) => {
				if (settledExit) return Promise.resolve(false);
				const id = nextSyncId++;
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
