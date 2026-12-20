import { BootError } from "./load.ts";
import { checkCommandName, CommandError, fetchOver, MemoryFs, PtyError, type Bluetooth, type ByteDuplex, type CameraFormat, type FsTree, type GlHost, type HostCommand, type KernelSnapshot, type KernelTransport, type ProfileOptions, type ProfileReport, type Serial, type Shm, type ShmStats, type SnapshotOptions, type Usb, type VaHost } from "@wasys-dev/unkernel/core/internals";
import type { TailscaleClient } from "@wasys-dev/unkernel/tailscale";
import { DisplayHost, type InputEvent } from "./devices.ts";
import { MemoryOverlayStore, type OverlayStore } from "./disk.ts";
import { MemFs, adaptPosixFsToHostFs, isPosixFs } from "./fs.ts";
import type { Fs as PosixFs } from "./posix-fs.ts";
import { HostFsBridge, type HostFsRequest, type HostFsResponse } from "./host-fs.ts";
import { codeArenaStatsToJitStats, probeJitCapabilities, type KernelJitHandle, type ProbedJitCapabilities } from "./jit-host.ts";
import { createSnapshot, restoreSnapshot, type VmSnapshot } from "./snapshot.ts";
import type { AttachOptions, Pty as TtyPty, TtySessionSnapshot } from "@wasys-dev/unkernel/core/internals";
import type { VsockConnection, VsockHost, VsockListener, VsockStats } from "./vsock.ts";
import type {
	CreateKernelOptions,
	DisplayFrame,
	DisplayMode,
	DisplaySize,
	DistroInfo,
	Evdev,
	ExecOptions,
	ExecResult,
	ExitResult,
	HostFs,
	InstanceStats,
	KernelHandle,
	MountHandle,
	MountOptions,
	Pty,
	SoundState,
	SpawnOptions,
	Subprocess,
	VkStats,
	GpuStats,
	WorkerOption,
} from "./types.ts";

export type SerializableCreateKernelOptions = Omit<
	CreateKernelOptions,
	"signal" | "onOutput" | "onDisplay" | "onInput" | "onProgress" | "onWorkerMessage" | "log" | "mounts" | "runtime" | "commands" | "netTunnel" | "onTailscale" | "onDiskError"
>;

function sanitizeWorkerBootOptions(opts: CreateKernelOptions): SerializableCreateKernelOptions {
	const {
		signal: _s,
		onOutput: _o,
		onDisplay: _d,
		onInput: _i,
		onProgress: _p,
		onWorkerMessage: _w,
		log: _l,
		mounts: _m,
		runtime: _r,
		commands: _c,
		netTunnel: _nt,
		onTailscale: _ot,
		onDiskError: _od,
		sound,
		oci,
		...rest
	} = opts;
	const serializableSound = sound && typeof sound === "object" ? true : sound;
	const base = {
		...rest,
		...(serializableSound !== undefined ? { sound: serializableSound } : {}),
	};
	if (oci && typeof oci === "object") {
		const { fetch: _f, onProgress: _op, ...serializableOci } = oci;
		return { ...base, oci: serializableOci };
	}
	return { ...base, ...(oci !== undefined ? { oci } : {}) };
}

export type WorkerRpcRequest =
	| { id: number; op: "boot"; opts: SerializableCreateKernelOptions }
	| { id: number; op: "write"; data: Uint8Array }
	| { id: number; op: "resize"; cols: number; rows: number }
	| { id: number; op: "exec"; file: string; args: readonly string[]; opts: ExecOptions }
	| { id: number; op: "sync"; opts?: { timeout?: number } }
	| { id: number; op: "stop"; res?: { code?: number; reason?: string } }
	| { id: number; op: "stats" }
	| { id: number; op: "saveSnapshot" }
	| { id: number; op: "kernelSnapshot"; opts?: { stop?: boolean } }
	| { id: number; op: "restoreSnapshot"; snapshot: VmSnapshot }
	| { id: number; op: "mount"; path: string; readOnly?: boolean; initialFiles?: Record<string, Uint8Array> }
	| { id: number; op: "umount"; path: string }
	| { id: number; op: "fs"; req: HostFsRequest }
	| { id: number; op: "updateDisplaySize"; size?: DisplaySize }
	| { id: number; op: "evdev"; event: InputEvent }
	| { id: number; op: "deviceStats" }
	| { id: number; op: "profile"; opts?: ProfileOptions }
	| { id: number; op: "restart"; opts: SerializableCreateKernelOptions };

export type WorkerRpcMessage =
	| { type: "reply"; id: number; ok: true; result?: unknown }
	| { type: "reply"; id: number; ok: false; error: string }
	| { type: "output"; bytes: Uint8Array }
	| { type: "displayFrame"; frame: DisplayFrame }
	| { type: "displayMode"; mode: DisplayMode | null }
	| { type: "exit"; result: ExitResult };

export interface WorkerKernelTransport {
	readonly mountsHandledAtBoot?: boolean;
	postMessage(msg: WorkerRpcRequest): void;
	onMessage(handler: (msg: WorkerRpcMessage) => void): () => void;
	connect?(port: number, opts?: { signal?: AbortSignal }): Promise<ByteDuplex>;
	spawn?(file: string | undefined, args: readonly string[] | undefined, opts?: SpawnOptions): Promise<Pty | Subprocess>;
	addCommand?(name: string, fn: HostCommand, opts?: { timeout?: number }): Promise<void>;
	removeCommand?(name: string, opts?: { timeout?: number }): Promise<void>;
	attach?(session: string | TtySessionSnapshot, opts?: AttachOptions): Promise<TtyPty>;
	mount?(path: string, fs: HostFs | PosixFs | FsTree, opts?: MountOptions): Promise<MountHandle>;
	umount?(path: string): Promise<void>;
	getVsock?(): VsockHost | undefined;
	getShm?(): Shm | undefined;
	terminate(): Promise<void> | void;
}

export interface InProcessWorkerOptions {
	overlay?: OverlayStore;
	hostFs?: HostFsBridge;
	mountsHandledAtBoot?: boolean;
}

/**
 * In-process worker transport adapter for Node/Browser unit testing or single-thread fallback.
 */
export function createInProcessWorkerTransport(
	factory: (opts: CreateKernelOptions) => Promise<KernelHandle>,
	transportOpts: InProcessWorkerOptions = {}
): WorkerKernelTransport {
	const listeners = new Set<(msg: WorkerRpcMessage) => void>();
	const overlay = transportOpts.overlay ?? new MemoryOverlayStore();
	const hostFs = transportOpts.hostFs ?? new HostFsBridge();
	let kernel: KernelHandle | undefined;
	let unsubOutput: (() => void) | undefined;
	let unsubDisplayFrame: (() => void) | undefined;
	let suppressExitEvent = false;

	const emit = (msg: WorkerRpcMessage) => {
		for (const cb of listeners) cb(msg);
	};

	const bootInternal = async (
		opts: SerializableCreateKernelOptions
	) => {
		let postBoot = false;
		kernel = await factory({
			...opts,
			onOutput: (bytes) => {
				if (!postBoot) emit({ type: "output", bytes });
			},
			onDisplay: (mode) => emit({ type: "displayMode", mode }),
		});
		postBoot = true;
		unsubOutput?.();
		unsubOutput = kernel.onOutput((bytes) => emit({ type: "output", bytes }));
		unsubDisplayFrame?.();
		const displayObj = kernel.display as { onFrame?: (cb: (frame: DisplayFrame) => void) => () => void; mode: DisplayMode | null } | undefined;
		unsubDisplayFrame = displayObj?.onFrame?.((frame) => emit({ type: "displayFrame", frame }));
		if (displayObj?.mode) {
			emit({ type: "displayMode", mode: displayObj.mode });
		}
		const currentKernel = kernel;
		void currentKernel.exited.then((result) => {
			if (!suppressExitEvent && kernel === currentKernel) {
				emit({ type: "exit", result });
			}
		});
		return {
			cmdline: kernel.cmdline,
			distro: kernel.distro,
			memoryMiB: kernel.memoryMiB,
			memory64: kernel.memory64,
		};
	};

	return {
		mountsHandledAtBoot: transportOpts.mountsHandledAtBoot,
		postMessage(req: WorkerRpcRequest) {
			void (async () => {
				try {
					switch (req.op) {
					case "boot": {
						const result = await bootInternal(req.opts);
						emit({ type: "reply", id: req.id, ok: true, result });
						break;
					}
					case "restart": {
						if (kernel) {
							suppressExitEvent = true;
							try {
								await kernel.stop();
							} finally {
								suppressExitEvent = false;
							}
						}
						const result = await bootInternal(req.opts);
						emit({ type: "reply", id: req.id, ok: true, result });
						break;
					}
					case "write":
						kernel?.write(req.data);
						emit({ type: "reply", id: req.id, ok: true });
						break;
					case "resize":
						kernel?.resize(req.cols, req.rows);
						emit({ type: "reply", id: req.id, ok: true });
						break;
					case "exec": {
						if (!kernel) throw new BootError("boot", "Worker kernel not booted");
						const res = await kernel.exec(req.file, req.args, req.opts);
						emit({ type: "reply", id: req.id, ok: true, result: res });
						break;
					}
					case "sync": {
						const ok = kernel ? await kernel.sync(req.opts) : true;
						emit({ type: "reply", id: req.id, ok: true, result: ok });
						break;
					}
					case "stop": {
						const res = kernel ? await kernel.stop(req.res) : {
							kind: "stopped" as const,
							code: req.res?.code ?? 0,
							...(req.res?.reason !== undefined ? { reason: req.res.reason } : {}),
						};
						emit({ type: "reply", id: req.id, ok: true, result: res });
						break;
					}
					case "stats": {
						if (!kernel) throw new BootError("boot", "Worker kernel not booted");
						emit({ type: "reply", id: req.id, ok: true, result: kernel.stats() });
						break;
					}
					case "deviceStats": {
						if (!kernel) throw new BootError("boot", "Worker kernel not booted");
						emit({
							type: "reply",
							id: req.id,
							ok: true,
							result: {
								gpu: kernel.gpu?.stats(),
								vk: kernel.vk?.stats(),
								sound: kernel.sound ? { state: kernel.sound.state, playing: kernel.sound.playing } : undefined,
								soundIn: kernel.soundIn ? { state: kernel.soundIn.state, capturing: kernel.soundIn.capturing } : undefined,
								vsock: (kernel as { vsock?: { stats(): VsockStats } }).vsock?.stats(),
								shm: kernel.shm?.stats,
							},
						});
						break;
					}
					case "profile": {
						const report = kernel?.profile ? await kernel.profile(req.opts) : undefined;
						emit({ type: "reply", id: req.id, ok: true, result: report });
						break;
					}
					case "saveSnapshot": {
						const snap = await createSnapshot({
							arch: kernel?.distro?.arch ?? "x86_64",
							memoryMiB: kernel?.memoryMiB ?? 256,
							cmdline: kernel?.cmdline ?? "",
							overlay,
						});
						emit({ type: "reply", id: req.id, ok: true, result: snap });
						break;
					}
					case "kernelSnapshot": {
						if (!kernel) throw new BootError("boot", "Worker kernel not booted");
						if (!kernel.snapshot) throw new BootError("boot", "Worker kernel does not support snapshot");
						const snap = await kernel.snapshot(req.opts);
						emit({ type: "reply", id: req.id, ok: true, result: snap });
						break;
					}
					case "restoreSnapshot": {
						await restoreSnapshot(req.snapshot, overlay);
						emit({ type: "reply", id: req.id, ok: true });
						break;
					}
					case "mount": {
						const fs = new MemFs(req.initialFiles);
						hostFs.mount(req.path, fs, { readOnly: req.readOnly });
						if (kernel) await kernel.mount(req.path, fs, { readOnly: req.readOnly });
						emit({ type: "reply", id: req.id, ok: true });
						break;
					}
					case "umount": {
						hostFs.umount(req.path);
						if (kernel) await kernel.umount(req.path);
						emit({ type: "reply", id: req.id, ok: true });
						break;
					}
					case "fs": {
						const res: HostFsResponse = await hostFs.dispatch(req.req);
						emit({ type: "reply", id: req.id, ok: true, result: res });
						break;
					}
					case "updateDisplaySize": {
						kernel?.updateDisplaySize(req.size);
						emit({ type: "reply", id: req.id, ok: true });
						break;
					}
					case "evdev": {
						const ev = req.event;
						if (kernel?.evdev) {
							if (ev.kind === "key") kernel.evdev.key(ev.args[0] ?? 0, Boolean(ev.args[1]));
							else if (ev.kind === "mouseMove") kernel.evdev.mouseMove(ev.args[0] ?? 0, ev.args[1] ?? 0);
							else if (ev.kind === "mouseButton") kernel.evdev.mouseButton(ev.args[0] ?? 0, Boolean(ev.args[1]));
							else if (ev.kind === "wheel") kernel.evdev.wheel(ev.args[0] ?? 0);
						}
						emit({ type: "reply", id: req.id, ok: true });
						break;
					}
					}
				} catch (err) {
					emit({ type: "reply", id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
				}
			})();
		},
		onMessage(handler) {
			listeners.add(handler);
			return () => listeners.delete(handler);
		},
		async connect(port: number, opts?: { signal?: AbortSignal }): Promise<ByteDuplex> {
			if (!kernel || typeof kernel.connect !== "function") {
				throw new BootError("boot", "Worker kernel does not support connect()");
			}
			return kernel.connect(port, opts);
		},
		async spawn(file: string | undefined, args: readonly string[] | undefined, opts?: SpawnOptions): Promise<Pty | Subprocess> {
			if (!kernel) {
				throw new BootError("boot", "Worker kernel not booted");
			}
			return kernel.spawn(file, args, opts as never);
		},
		async addCommand(name: string, fn: HostCommand, opts?: { timeout?: number }): Promise<void> {
			if (!kernel) {
				throw new BootError("boot", "Worker kernel not booted");
			}
			await kernel.addCommand(name, fn, opts);
		},
		async removeCommand(name: string, opts?: { timeout?: number }): Promise<void> {
			if (!kernel) {
				throw new BootError("boot", "Worker kernel not booted");
			}
			await kernel.removeCommand(name, opts);
		},
		async attach(session: string | TtySessionSnapshot, opts?: AttachOptions): Promise<TtyPty> {
			if (!kernel) {
				throw new BootError("boot", "Worker kernel not booted");
			}
			if (!kernel.attach) {
				throw new BootError("boot", "Worker kernel does not support attach()");
			}
			return kernel.attach(session, opts);
		},
		async mount(path: string, fs: HostFs | PosixFs | FsTree, opts?: MountOptions): Promise<MountHandle> {
			if (!kernel) throw new BootError("boot", "Worker kernel not booted");
			const handle = await kernel.mount(path, fs, opts);
			const rawFs = isPosixFs(fs as HostFs | PosixFs)
				? (fs as PosixFs)
				: typeof (fs as HostFs).readFile === "function" && typeof (fs as HostFs).stat === "function"
					? (fs as HostFs)
					: (new MemoryFs(fs as FsTree) as unknown as PosixFs);
			const hfs = isPosixFs(rawFs) ? adaptPosixFsToHostFs(rawFs) : rawFs;
			hostFs.mount(path, hfs, { readOnly: opts?.readOnly });
			return {
				path: handle.path,
				readonly: handle.readonly,
				get mounted() {
					return handle.mounted;
				},
				unmount: async () => {
					await handle.unmount();
					hostFs.umount(path);
				},
			};
		},
		async umount(path: string): Promise<void> {
			if (!kernel) throw new BootError("boot", "Worker kernel not booted");
			await kernel.umount(path);
			hostFs.umount(path);
		},
		getVsock(): VsockHost | undefined {
			return (kernel as { vsock?: VsockHost } | undefined)?.vsock;
		},
		getShm(): Shm | undefined {
			return kernel?.shm;
		},
		async terminate() {
			unsubOutput?.();
			unsubDisplayFrame?.();
			if (kernel) await kernel.stop();
			listeners.clear();
		},
	};
}

export class WorkerKernel implements KernelHandle {
	private readonly rpcTransport: WorkerKernelTransport;
	private readonly outputListeners = new Set<(bytes: Uint8Array) => void>();
	private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; op?: string }>();
	private outputClosed = false;
	private readonly mountsMap = new Map<string, { fs: HostFs; readOnly: boolean }>();
	private readonly hostCommands = new Map<string, HostCommand>();
	private nextId = 1;
	private stopPromise?: Promise<ExitResult>;
	private bootedOpts: CreateKernelOptions;
	private exitedResolve!: (res: ExitResult) => void;
	private streamController?: ReadableStreamDefaultController<Uint8Array>;
	private cachedStats: InstanceStats = {
		syscalls: 0,
		jitBlocksCompiled: 0,
		jitExecutions: 0,
		stdoutBytes: 0,
		stderrBytes: 0,
		uptimeMs: 0,
		cpus: 1,
		compileMs: 0,
		block: { reads: 0, writes: 0, bytesRead: 0, bytesWritten: 0 },
		jit: { blocksCompiled: 0, compileMs: 0, indirectMisses: 0, directHits: 0 },
	};

	cmdline = "";
	distro: DistroInfo | undefined;
	memoryMiB = 256;
	memory64 = true;
	readonly transport: KernelTransport;
	readonly exited: Promise<ExitResult>;
	readonly output: ReadableStream<Uint8Array>;
	readonly input: WritableStream<Uint8Array | string>;
	private displayHost?: DisplayHost;
	readonly display: DisplayHost | undefined = undefined;
	readonly evdev: Evdev | undefined = undefined;
	readonly sound: { readonly state: SoundState; readonly playing: boolean } | undefined = undefined;
	readonly soundIn: { readonly state: SoundState; readonly capturing: boolean } | undefined = undefined;
	readonly camera: { readonly format: CameraFormat | null } | undefined = undefined;
	readonly gpu: { stats(): GpuStats } | undefined = undefined;
	readonly vk: { stats(): VkStats } | undefined = undefined;
	readonly vsock: {
		readonly guestCid: number;
		connect(port: number): Promise<VsockConnection>;
		listen(port: number, handler?: (conn: VsockConnection) => void): VsockListener;
		onKnock?(port: number, cb: () => void): () => void;
		stats(): VsockStats;
	} | undefined = undefined;
	readonly shm: Shm | undefined = undefined;
	readonly serial: Serial | undefined = undefined;
	readonly bluetooth: Bluetooth | undefined = undefined;
	readonly usb: Usb | undefined = undefined;
	readonly gl: GlHost | undefined = undefined;
	readonly va: VaHost | undefined = undefined;
	readonly tailscale: TailscaleClient | undefined = undefined;
	readonly jit: KernelJitHandle;

	get commands(): ReadonlyMap<string, HostCommand> {
		return this.hostCommands;
	}

	get mounts(): ReadonlyMap<string, { fs: HostFs; readOnly: boolean }> {
		return this.mountsMap;
	}
	private readonly jitCapabilities: ProbedJitCapabilities;
	private cachedGpuStats: GpuStats = { enabled: true, backend: "swrast", virgl: false, framesRendered: 0 };
	private cachedVkStats: VkStats = { enabled: true, naga: false, commandsSubmitted: 0 };
	private cachedSoundState: { state: SoundState; playing: boolean } = {
		state: { rate: 48000, channels: 2, format: "s16le" },
		playing: false,
	};
	private cachedSoundInState: { state: SoundState; capturing: boolean } = {
		state: { rate: 48000, channels: 2, format: "s16le" },
		capturing: false,
	};
	private cachedShmStats: ShmStats = {
		open: 0,
		reads: 0,
		bytesRead: 0,
		inPlaceReads: 0,
		writes: 0,
		bytesWritten: 0,
	};
	private cachedVsockStats: VsockStats = {
		activeConnections: 0,
		totalConnections: 0,
		bytesTx: 0,
		bytesRx: 0,
		open: 0,
		accepted: 0,
		connected: 0,
		refused: 0,
		resets: 0,
		bytesIn: 0,
		bytesOut: 0,
	};

	constructor(transport: WorkerKernelTransport, opts: CreateKernelOptions & WorkerOption = {}) {
		this.rpcTransport = transport;
		this.bootedOpts = opts;
		this.transport = opts.shared === false ? "messages" : "shared";
		if (opts.commands && Object.keys(opts.commands).length > 0) {
			if (opts.vsock === false) {
				throw new CommandError("ENODEV", "commands require vsock");
			}
			for (const [name, fn] of Object.entries(opts.commands)) {
				checkCommandName(name);
				if (typeof fn !== "function") {
					throw new TypeError(`command ${name}: the handler is not a function`);
				}
				this.hostCommands.set(name, fn);
			}
		}
		const arenaEnabled = typeof opts.codeArena === "boolean" ? opts.codeArena : (opts.codeArena?.enabled ?? false);
		this.jitCapabilities = probeJitCapabilities({ enabled: arenaEnabled });
		this.jit = {
			stats: () =>
				codeArenaStatsToJitStats(
					{
						blocksCompiled: this.cachedStats.jit.blocksCompiled,
						compileMs: this.cachedStats.jit.compileMs,
						hits: this.cachedStats.jit.directHits,
						misses: this.cachedStats.jit.indirectMisses,
					},
					{ enabled: arenaEnabled },
				),
			caps: () => (arenaEnabled ? this.jitCapabilities.caps : 0),
			capabilities: () => this.jitCapabilities,
		};
		if (opts.display) {
			this.displayHost = new DisplayHost(opts.display, opts.onDisplay);
			this.display = this.displayHost;
		}
		if (opts.gpu) {
			this.gpu = { stats: () => ({ ...this.cachedGpuStats }) };
		}
		if (opts.vk) {
			this.vk = { stats: () => ({ ...this.cachedVkStats }) };
		}
		if (opts.vsock !== false) {
			const self = this;
			this.vsock = {
				get guestCid() {
					return self.rpcTransport.getVsock?.()?.guestCid ?? 3;
				},
				connect(port: number) {
					const v = self.rpcTransport.getVsock?.();
					if (!v) return Promise.reject(new BootError("support", "WorkerKernel transport does not support vsock.connect()"));
					return v.connect(port);
				},
				listen(port: number, handler?: (conn: VsockConnection) => void) {
					const v = self.rpcTransport.getVsock?.();
					if (!v) throw new BootError("support", "WorkerKernel transport does not support vsock.listen()");
					return v.listen(port, handler);
				},
				onKnock(port: number, cb: () => void) {
					const v = self.rpcTransport.getVsock?.() as { onKnock?: (p: number, fn: () => void) => () => void } | undefined;
					return v?.onKnock ? v.onKnock(port, cb) : () => {};
				},
				stats: () => self.rpcTransport.getVsock?.()?.stats() ?? { ...this.cachedVsockStats },
			};
		}
		if (opts.shm) {
			const self = this;
			this.shm = {
				get inPlace() {
					return self.rpcTransport.getShm?.()?.inPlace ?? false;
				},
				get stats() {
					return self.rpcTransport.getShm?.()?.stats ?? { ...self.cachedShmStats };
				},
				open(name, openOpts) {
					const s = self.rpcTransport.getShm?.();
					if (!s) return Promise.reject(new BootError("support", "WorkerKernel transport does not support shm.open()"));
					return s.open(name, openOpts);
				},
				create(name, size, createOpts) {
					const s = self.rpcTransport.getShm?.();
					if (!s) return Promise.reject(new BootError("support", "WorkerKernel transport does not support shm.create()"));
					return s.create(name, size, createOpts);
				},
				openId(id) {
					const s = self.rpcTransport.getShm?.();
					if (!s) return Promise.reject(new BootError("support", "WorkerKernel transport does not support shm.openId()"));
					return s.openId(id);
				},
			};
		}
		if (opts.sound) {
			const self = this;
			this.sound = {
				get state() {
					return self.cachedSoundState.state;
				},
				get playing() {
					return self.cachedSoundState.playing;
				},
			};
		}
		if (opts.soundIn) {
			const self = this;
			this.soundIn = {
				get state() {
					return self.cachedSoundInState.state;
				},
				get capturing() {
					return self.cachedSoundInState.capturing;
				},
			};
		}
		this.evdev = {
			key: (code, pressed) => {
				void this.call<void>({ op: "evdev", event: { kind: "key", args: [code, pressed ? 1 : 0] } } as Omit<WorkerRpcRequest, "id">);
			},
			mouseMove: (dx, dy) => {
				void this.call<void>({ op: "evdev", event: { kind: "mouseMove", args: [dx, dy] } } as Omit<WorkerRpcRequest, "id">);
			},
			mouseButton: (button, pressed) => {
				void this.call<void>({ op: "evdev", event: { kind: "mouseButton", args: [button, pressed ? 1 : 0] } } as Omit<WorkerRpcRequest, "id">);
			},
			wheel: (delta) => {
				void this.call<void>({ op: "evdev", event: { kind: "wheel", args: [delta] } } as Omit<WorkerRpcRequest, "id">);
			},
		};
		this.exited = new Promise<ExitResult>((resolve) => {
			this.exitedResolve = resolve;
		});
		this.output = new ReadableStream<Uint8Array>({
			start: (controller) => {
				this.streamController = controller;
			},
		});
		this.input = new WritableStream<Uint8Array | string>({
			write: (chunk) => {
				this.write(chunk);
			},
		});
		if (opts.onOutput) {
			this.outputListeners.add(opts.onOutput);
		}
		this.rpcTransport.onMessage((msg) => {
			if (msg.type === "output") {
				this.cachedStats.stdoutBytes += msg.bytes.byteLength;
				this.streamController?.enqueue(msg.bytes);
				for (const cb of this.outputListeners) cb(msg.bytes);
			} else if (msg.type === "displayFrame") {
				this.displayHost?.pushFrame(msg.frame);
			} else if (msg.type === "displayMode") {
				if (msg.mode) {
					if (!this.displayHost) {
						this.displayHost = new DisplayHost({ width: msg.mode.width, height: msg.mode.height }, this.bootedOpts.onDisplay);
						(this as { display: DisplayHost | undefined }).display = this.displayHost;
					} else {
						this.displayHost.updateSize({ width: msg.mode.width, height: msg.mode.height });
					}
				} else {
					this.bootedOpts.onDisplay?.(null);
				}
			} else if (msg.type === "exit") {
				// The worker died (or the kernel exited unexpectedly): every in-flight
				// call would otherwise hang forever waiting for a reply that never
				// comes. A pending stop(), kernelSnapshot({ stop: true }) or restart()
				// legitimately resolves after the exit event, so those are kept
				// alive; everything else is rejected with a clear error.
				const resolveAfterExit = new Set(["stop", "kernelSnapshot", "restart"]);
				for (const [id, entry] of [...this.pending]) {
					if (entry.op !== undefined && resolveAfterExit.has(entry.op)) continue;
					this.pending.delete(id);
					entry.reject(new Error(`WorkerKernel: worker exited before replying to '${entry.op ?? "call"}'`));
				}
				this.exitedResolve(msg.result);
				this.closeOutputStream();
			} else if (msg.type === "reply") {
				const entry = this.pending.get(msg.id);
				if (!entry) return;
				this.pending.delete(msg.id);
				if (msg.ok) entry.resolve(msg.result);
				else entry.reject(new Error(msg.error));
			}
		});
	}

	private call<T>(req: Omit<WorkerRpcRequest, "id">): Promise<T> {
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, op: (req as { op?: string }).op });
			this.rpcTransport.postMessage({ ...req, id } as WorkerRpcRequest);
		});
	}

	private closeOutputStream(): void {
		if (this.outputClosed) return;
		this.outputClosed = true;
		try {
			this.streamController?.close();
		} catch {
			// already closed or errored
		}
	}

	private async applyInitialMounts(): Promise<void> {
		const mounts = this.bootedOpts.mounts;
		if (!mounts) return;
		if (Array.isArray(mounts)) {
			for (const spec of mounts) {
				await this.mount(spec.path, spec.fs, { readOnly: spec.readOnly });
			}
		} else {
			for (const [mountPath, entry] of Object.entries(mounts)) {
				if (entry && typeof entry === "object" && "fs" in entry && (entry as { fs?: unknown }).fs) {
					const m = entry as { fs: HostFs | PosixFs | FsTree; readOnly?: boolean };
					await this.mount(mountPath, m.fs, { readOnly: m.readOnly });
				} else {
					await this.mount(mountPath, entry as HostFs | PosixFs | FsTree);
				}
			}
		}
	}

	private async syncDeviceStats(): Promise<void> {
		if (!this.gpu && !this.vk && !this.sound && !this.soundIn && !this.vsock && !this.shm) return;
		try {
			const dev = await this.call<{
				gpu?: GpuStats;
				vk?: VkStats;
				sound?: { state: SoundState; playing: boolean };
				soundIn?: { state: SoundState; capturing: boolean };
				vsock?: VsockStats;
				shm?: ShmStats;
			}>({
				op: "deviceStats",
			} as Omit<WorkerRpcRequest, "id">);
			if (dev.gpu) this.cachedGpuStats = dev.gpu;
			if (dev.vk) this.cachedVkStats = dev.vk;
			if (dev.sound) this.cachedSoundState = dev.sound;
			if (dev.soundIn) this.cachedSoundInState = dev.soundIn;
			if (dev.vsock) this.cachedVsockStats = dev.vsock;
			if (dev.shm) this.cachedShmStats = dev.shm;
		} catch {
			// Custom transports may omit deviceStats RPC.
		}
	}

	async boot(): Promise<this> {
		if (this.bootedOpts.signal?.aborted) {
			throw new BootError("aborted", "Worker kernel boot aborted");
		}
		const serializable = sanitizeWorkerBootOptions(this.bootedOpts);
		const info = await this.call<{ cmdline: string; distro?: DistroInfo; memoryMiB: number; memory64: boolean }>({
			op: "boot",
			opts: serializable,
		} as Omit<WorkerRpcRequest, "id">);
		this.cmdline = info.cmdline;
		this.distro = info.distro;
		this.memoryMiB = info.memoryMiB;
		this.memory64 = info.memory64;
		if (!this.rpcTransport.mountsHandledAtBoot) {
			await this.applyInitialMounts();
		}
		await this.syncDeviceStats();
		return this;
	}

	onOutput(listener: (bytes: Uint8Array) => void): () => void {
		this.outputListeners.add(listener);
		return () => this.outputListeners.delete(listener);
	}

	write(data: string | Uint8Array): void {
		const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
		void this.call<void>({ op: "write", data: bytes } as Omit<WorkerRpcRequest, "id">);
	}

	resize(cols: number, rows: number): void {
		void this.call<void>({ op: "resize", cols, rows } as Omit<WorkerRpcRequest, "id">);
	}

	updateDisplaySize(size?: DisplaySize): void {
		this.displayHost?.updateSize(size);
		void this.call<void>({ op: "updateDisplaySize", size } as Omit<WorkerRpcRequest, "id">);
	}

	frame(out?: Uint8ClampedArray): DisplayFrame | null {
		return this.displayHost ? this.displayHost.frame(out) : null;
	}

	async readFrame(out?: Uint8ClampedArray): Promise<DisplayFrame | null> {
		return this.frame(out);
	}

	async sync(opts?: { timeout?: number }): Promise<boolean> {
		const call = this.call<boolean>({ op: "sync", opts } as Omit<WorkerRpcRequest, "id">);
		if (opts?.timeout == null) {
			return call;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				call,
				new Promise<boolean>((resolve) => {
					timer = setTimeout(() => resolve(false), opts.timeout);
				}),
			]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}

	async addCommand(name: string, fn: HostCommand, opts?: { timeout?: number }): Promise<void> {
		checkCommandName(name);
		if (typeof fn !== "function") {
			throw new TypeError(`command ${name}: the handler is not a function`);
		}
		if (this.bootedOpts.vsock === false) {
			throw new CommandError("ENODEV", "commands require vsock");
		}
		await this.rpcTransport.addCommand?.(name, fn, opts);
		this.hostCommands.set(name, fn);
	}

	async removeCommand(name: string, opts?: { timeout?: number }): Promise<void> {
		await this.rpcTransport.removeCommand?.(name, opts);
		this.hostCommands.delete(name);
	}

	async profile(opts?: ProfileOptions): Promise<ProfileReport | undefined> {
		try {
			return await this.call<ProfileReport | undefined>({ op: "profile", opts } as Omit<WorkerRpcRequest, "id">);
		} catch {
			return undefined;
		}
	}

	async attach(session: string | TtySessionSnapshot, opts?: AttachOptions): Promise<TtyPty> {
		if (this.bootedOpts.vsock === false) {
			throw new PtyError("ENODEV", "attach() requires vsock");
		}
		if (this.rpcTransport.attach) {
			return this.rpcTransport.attach(session, opts);
		}
		throw new BootError("boot", "PTY attach requires direct vsock access and is not supported over WorkerKernel RPC");
	}

	async stop(res?: { code?: number; reason?: string }): Promise<ExitResult> {
		if (this.stopPromise) return this.stopPromise;
		this.stopPromise = (async () => {
			try {
				const exitRes = await this.call<ExitResult>({ op: "stop", res } as Omit<WorkerRpcRequest, "id">);
				this.exitedResolve(exitRes);
				return exitRes;
			} finally {
				await this.rpcTransport.terminate();
				this.closeOutputStream();
			}
		})();
		return this.stopPromise;
	}

	async restart(): Promise<this> {
		const serializable = sanitizeWorkerBootOptions(this.bootedOpts);
		const info = await this.call<{ cmdline: string; distro?: DistroInfo; memoryMiB: number; memory64: boolean }>({
			op: "restart",
			opts: serializable,
		} as Omit<WorkerRpcRequest, "id">);
		this.cmdline = info.cmdline;
		this.distro = info.distro;
		this.memoryMiB = info.memoryMiB;
		this.memory64 = info.memory64;
		if (!this.rpcTransport.mountsHandledAtBoot) {
			await this.applyInitialMounts();
		}
		await this.syncDeviceStats();
		return this;
	}

	stats(): InstanceStats {
		return {
			...this.cachedStats,
			...(this.shm ? { shm: this.shm.stats } : {}),
		};
	}

	async refreshStats(): Promise<InstanceStats> {
		this.cachedStats = await this.call<InstanceStats>({ op: "stats" } as Omit<WorkerRpcRequest, "id">);
		await this.syncDeviceStats();
		return this.stats();
	}

	async saveSnapshot(): Promise<VmSnapshot> {
		return this.call<VmSnapshot>({ op: "saveSnapshot" } as Omit<WorkerRpcRequest, "id">);
	}

	async snapshot(opts?: SnapshotOptions): Promise<KernelSnapshot> {
		const snap = await this.call<KernelSnapshot>({
			op: "kernelSnapshot",
			...(opts?.stop !== undefined ? { opts: { stop: opts.stop } } : {}),
		} as Omit<WorkerRpcRequest, "id">);
		if (opts?.commit) {
			const controller = new AbortController();
			await opts.commit(snap, controller.signal);
			if (opts.hold) {
				const decision = await opts.hold(snap, new AbortController().signal);
				if (decision === "stop") {
					await this.stop({ code: 0, reason: "stopped after a snapshot" });
				}
			}
		}
		return snap;
	}

	async restoreSnapshot(snapshot: VmSnapshot): Promise<void> {
		await this.call<void>({ op: "restoreSnapshot", snapshot } as Omit<WorkerRpcRequest, "id">);
	}

	exec(file: string, args?: readonly string[], opts?: ExecOptions & { encoding?: "utf8" }): Promise<ExecResult<string>>;
	exec(file: string, args: readonly string[] | undefined, opts: ExecOptions & { encoding: "buffer" }): Promise<ExecResult<Uint8Array>>;
	exec(file: string, args: readonly string[] = [], opts: ExecOptions = {}): Promise<ExecResult<string> | ExecResult<Uint8Array>> {
		const { signal, ...serializableOpts } = opts;
		if (signal?.aborted) {
			return Promise.reject(new PtyError("ABORTED", "exec() aborted"));
		}
		const call = this.call<ExecResult<string> | ExecResult<Uint8Array>>({
			op: "exec",
			file,
			args,
			opts: serializableOpts,
		} as Omit<WorkerRpcRequest, "id">);
		if (!signal) {
			return call;
		}
		return new Promise<ExecResult<string> | ExecResult<Uint8Array>>((resolve, reject) => {
			const onAbort = () => {
				reject(new PtyError("ABORTED", "exec() aborted"));
			};
			signal.addEventListener("abort", onAbort, { once: true });
			call.then(
				(res) => {
					signal.removeEventListener("abort", onAbort);
					resolve(res);
				},
				(err) => {
					signal.removeEventListener("abort", onAbort);
					reject(err);
				},
			);
		});
	}

	async spawn(file: string | undefined, args: readonly string[] | undefined, opts: SpawnOptions & { pty: false }): Promise<Subprocess>;
	async spawn(file?: string, args?: readonly string[], opts?: SpawnOptions): Promise<Pty>;
	async spawn(file?: string, args: readonly string[] = [], opts: SpawnOptions = {}): Promise<Pty | Subprocess> {
		if (this.rpcTransport.spawn) {
			return this.rpcTransport.spawn(file, args, opts);
		}
		const dataListeners = new Set<(d: Uint8Array) => void>();
		const stderrListeners = new Set<(d: Uint8Array) => void>();
		const execPromise = file
			? this.exec(file, args, { encoding: "buffer" }).then((r) => {
				if (r.stdout.byteLength > 0) for (const cb of dataListeners) cb(r.stdout);
				if (r.stderr.byteLength > 0) for (const cb of stderrListeners) cb(r.stderr);
				return r.code;
			})
			: Promise.resolve(0);
		if (opts.pty === false) {
			return {
				exited: execPromise,
				write: (d) => this.write(d),
				closeStdin: () => {},
				kill: () => void this.stop(),
				onStdout: (cb) => {
					dataListeners.add(cb);
					return () => dataListeners.delete(cb);
				},
				onStderr: (cb) => {
					stderrListeners.add(cb);
					return () => stderrListeners.delete(cb);
				},
			};
		}
		return {
			exited: execPromise,
			write: (d) => this.write(d),
			resize: (c, r) => this.resize(c, r),
			kill: () => void this.stop(),
			onData: (cb) => {
				dataListeners.add(cb);
				return () => dataListeners.delete(cb);
			},
		};
	}

	async mount(path: string, fs: HostFs | PosixFs | FsTree = new MemFs(), opts: MountOptions = {}): Promise<MountHandle> {
		if (this.rpcTransport.mount) {
			return this.rpcTransport.mount(path, fs, opts);
		}
		const rawFs: HostFs | PosixFs = isPosixFs(fs as HostFs | PosixFs)
			? (fs as PosixFs)
			: typeof (fs as HostFs).readFile === "function" && typeof (fs as HostFs).stat === "function"
				? (fs as HostFs)
				: (new MemoryFs(fs as FsTree) as unknown as PosixFs);
		const hostFs: HostFs = isPosixFs(rawFs) ? adaptPosixFsToHostFs(rawFs) : rawFs;
		this.mountsMap.set(path, { fs: hostFs, readOnly: opts.readOnly ?? false });
		let initialFiles: Record<string, Uint8Array> | undefined;
		try {
			initialFiles = {};
			const walk = async (dir: string) => {
				for (const name of await hostFs.readdir(dir)) {
					const full = dir === "/" ? `/${name}` : `${dir}/${name}`;
					const st = await hostFs.stat(full);
					if (st.type === "dir") await walk(full);
					else if (st.type === "file") initialFiles![full] = new Uint8Array(await hostFs.readFile(full));
				}
			};
			await walk("/");
		} catch {
			initialFiles = undefined;
		}
		await this.call<void>({
			op: "mount",
			path,
			readOnly: opts.readOnly,
			initialFiles,
		} as Omit<WorkerRpcRequest, "id">);
		const self = this;
		return {
			path,
			readonly: opts.readOnly ?? false,
			get mounted() {
				return self.mountsMap.has(path);
			},
			unmount: () => self.umount(path),
		};
	}

	async umount(path: string): Promise<void> {
		if (this.rpcTransport.umount) {
			return this.rpcTransport.umount(path);
		}
		this.mountsMap.delete(path);
		await this.call<void>({ op: "umount", path } as Omit<WorkerRpcRequest, "id">);
	}

	async dispatchFs(req: HostFsRequest): Promise<HostFsResponse> {
		return this.call<HostFsResponse>({ op: "fs", req } as Omit<WorkerRpcRequest, "id">);
	}

	async connect(port: number, opts?: { signal?: AbortSignal }): Promise<ByteDuplex> {
		if (opts?.signal?.aborted) {
			throw new PtyError("ABORTED", "connect() aborted");
		}
		if (this.bootedOpts.vsock === false) {
			throw new PtyError("ENODEV", "connect() requires vsock");
		}
		if (!this.rpcTransport.connect) {
			throw new BootError("support", "WorkerKernel transport does not support connect()");
		}
		return this.rpcTransport.connect(port, opts);
	}

	fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
		return fetchOver((port, opts) => this.connect(port, opts), input, init);
	}
}

function hasFunctionProp(obj: unknown): boolean {
	if (!obj || typeof obj !== "object") return false;
	for (const val of Object.values(obj as Record<string, unknown>)) {
		if (typeof val === "function") return true;
	}
	return false;
}

function validateWorkerDeviceObjects(opts: CreateKernelOptions): void {
	if (Array.isArray(opts.disks)) {
		for (let i = 0; i < opts.disks.length; i++) {
			const d = opts.disks[i] as unknown as Record<string, unknown> | undefined;
			if (d && typeof d === "object" && typeof d.kind !== "string") {
				throw new BootError(
					"boot",
					`disks[${i}] is a BlockDevice object, which cannot cross to the worker; pass a spec instead: { kind: "file", path }`,
				);
			}
		}
	}
	if (opts.net && typeof opts.net === "object") {
		const netRec = opts.net as unknown as Record<string, unknown>;
		if (typeof netRec.kind !== "string") {
			throw new BootError(
				"boot",
				'net is a NetDevice or NetBackend object, which cannot cross to the worker; pass a spec instead: { kind: "net", backend: { kind: "direct" } }',
			);
		}
		if (hasFunctionProp(netRec.tailscale)) {
			throw new BootError(
				"boot",
				"net.tailscale is a non-transferable TailscaleClient object, which cannot cross to the worker; pass a TailscaleSpec instead",
			);
		}
	}
	if (opts.serial && typeof opts.serial === "object") {
		const sRec = opts.serial as unknown as Record<string, unknown>;
		const badAttach = Array.isArray(sRec.attach) && sRec.attach.some((b) => hasFunctionProp(b));
		if (hasFunctionProp(sRec) || badAttach) {
			throw new BootError(
				"boot",
				"serial contains a non-transferable SerialBackend object, which cannot cross to the worker; pass a spec instead: { ports }",
			);
		}
	}
	if (opts.usb && typeof opts.usb === "object") {
		const uRec = opts.usb as unknown as Record<string, unknown>;
		const badAttach = Array.isArray(uRec.attach) && uRec.attach.some((b) => hasFunctionProp(b));
		if (hasFunctionProp(uRec) || badAttach) {
			throw new BootError(
				"boot",
				"usb contains a non-transferable UsbBackend object, which cannot cross to the worker; pass a spec instead: { ports }",
			);
		}
	}
	if (opts.bluetooth && typeof opts.bluetooth === "object") {
		const bRec = opts.bluetooth as unknown as Record<string, unknown>;
		if (hasFunctionProp(bRec) || hasFunctionProp(bRec.attach)) {
			throw new BootError(
				"boot",
				"bluetooth contains a non-transferable BluetoothController object, which cannot cross to the worker; pass a spec instead: true",
			);
		}
	}
	if (opts.camera && typeof opts.camera === "object") {
		const cRec = opts.camera as unknown as Record<string, unknown>;
		if (hasFunctionProp(cRec) || hasFunctionProp(cRec.source)) {
			throw new BootError(
				"boot",
				"camera contains a non-transferable CameraSource object, which cannot cross to the worker; pass a spec instead: true",
			);
		}
	}
}

export async function createWorkerKernel(
	transport: WorkerKernelTransport,
	opts: CreateKernelOptions & WorkerOption = {}
): Promise<WorkerKernel> {
	validateWorkerDeviceObjects(opts);
	const wk = new WorkerKernel(transport, opts);
	return wk.boot();
}
