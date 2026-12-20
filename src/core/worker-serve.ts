// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Adapted from pithings/unkernel (MIT) js/core/worker-serve.ts for wasys.

import type {
	CpuBlocker,
	CpuEndpoint,
	CpuInit,
	DeviceRegistry,
	ProfileReport,
	SamplerHandle,
	SamplerInit,
	UsbBackend,
	UsbDeviceKey,
} from "@wasys-dev/unkernel/core/internals";
import { checkJspi } from "./load.ts";
import type { Platform } from "./types.ts";
import type {
	FromWorker,
	ToWorker,
	WorkerBootSpec,
	WorkerExit,
	WorkerInstanceStats,
	WorkerPort,
} from "./worker-protocol.ts";

export interface ServedKernelInstance {
	write?(data: Uint8Array | string): void;
	resize?(cols: number, rows: number): void;
	sync?(timeoutMs?: number): Promise<boolean>;
	profile?(): Promise<ProfileReport | undefined> | ProfileReport | undefined;
	stop?(code?: number, reason?: string): Promise<void> | void;
	stats?(): WorkerInstanceStats;
	exited: Promise<WorkerExit>;
}

export interface ServeKernelPlatform {
	readFile?: Platform["readFile"];
	devices?: DeviceRegistry;
	spawnCpu?: (init: CpuInit, entryUrl?: URL | string) => CpuEndpoint;
	spawnSampler?: (init: SamplerInit) => SamplerHandle;
	whyNoCpus?: () => CpuBlocker | undefined;
	openUsb?: (key: UsbDeviceKey) => Promise<UsbBackend | undefined>;
	bootKernel?: (spec: WorkerBootSpec, port: WorkerPort) => Promise<ServedKernelInstance>;
}

export type WorkerMessagePort = WorkerPort;

export function serveKernel(port: WorkerPort, platform: ServeKernelPlatform): void {
	let instance: ServedKernelInstance | undefined;
	let booted = false;

	const safePost = (msg: FromWorker): void => {
		try {
			port.post(msg);
		} catch {
			// port is gone; nothing more to do
		}
	};

	const safeStats = (): WorkerInstanceStats =>
		instance?.stats ? instance.stats() : { idles: 0, yields: 0, switches: 0 };

	void checkJspi()
		.then((r) => safePost({ t: "ready", jspi: r.ok }))
		.catch(() => safePost({ t: "ready", jspi: false }));

	const handleMessage = async (msg: ToWorker): Promise<void> => {
		switch (msg.t) {
			case "boot": {
				if (booted) {
					port.post({ t: "boot-error", stage: "boot", message: "worker kernel already booted" });
					return;
				}
				booted = true;
				try {
					if (!platform.bootKernel) {
						port.post({
							t: "boot-error",
							stage: "boot",
							message: "no bootKernel factory configured for serveKernel",
						});
						return;
					}
					instance = await platform.bootKernel(msg.spec, port);
					port.post({
						t: "started",
						cmdline: msg.spec.cmdline ?? "",
						memoryMiB: msg.spec.memoryMiB,
						memory64: Boolean(msg.spec.memory64),
						stats: safeStats(),
						disks: [],
						skipped: [],
					});
					void instance.exited.then(
						(result) => {
							safePost({ t: "exit", result, stats: safeStats(), disks: [] });
						},
						(err: unknown) => {
							safePost({
								t: "exit",
								result: {
									code: 1,
									reason: err instanceof Error ? err.message : String(err),
									kind: "error",
									error: err,
								},
								stats: safeStats(),
								disks: [],
							});
						},
					);
				} catch (err: unknown) {
					port.post({
						t: "boot-error",
						stage: "boot",
						message: err instanceof Error ? err.message : String(err),
					});
				}
				return;
			}
			case "input":
				instance?.write?.(msg.data);
				return;
			case "resize":
				if (Number.isFinite(msg.cols) && Number.isFinite(msg.rows) && msg.cols > 0 && msg.rows > 0) {
					instance?.resize?.(msg.cols, msg.rows);
				}
				return;
			case "sync": {
				const timeout =
					typeof msg.timeout === "number" && Number.isFinite(msg.timeout) && msg.timeout >= 0
						? msg.timeout
						: undefined;
				const ok = instance?.sync ? await instance.sync(timeout) : true;
				safePost({ t: "synced", id: msg.id, ok });
				return;
			}
			case "stop":
				await instance?.stop?.(msg.code, msg.reason);
				return;
			case "abort":
				await instance?.stop?.(1, "aborted");
				return;
			case "profile": {
				const report = instance?.profile ? await instance.profile() : undefined;
				safePost({ t: "profile-result", id: msg.id, report });
				return;
			}
			default:
				return;
		}
	};

	port.listen((msg) => {
		void handleMessage(msg).catch((err: unknown) => {
			// A failing op (e.g. sync throwing) must not become an unhandled
			// rejection that strands the parent waiting for its reply.
			const tag = msg && typeof msg === "object" ? (msg as { t?: string }).t : undefined;
			if (tag === "sync") {
				try {
					port.post({ t: "synced", id: (msg as { id: number }).id, ok: false });
				} catch {
					// port is gone; nothing more to do
				}
			} else if (tag === "profile") {
				try {
					port.post({ t: "profile-result", id: (msg as { id: number }).id });
				} catch {
					// port is gone; nothing more to do
				}
			}
			void err;
		});
	});
}
