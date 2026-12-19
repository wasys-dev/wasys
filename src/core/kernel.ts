import { CommandTable, parseCommands, type HostCommand, type KernelSnapshot } from "@wasys-dev/unkernel/core/internals";
import { DisplayHost, GpuHost, InputHost, SoundHost, VkHost, createCodeArenaBridge, type CodeArenaBridge } from "./devices.ts";
import { openHttpDisk } from "./disk.ts";
import { MemFs, MountManager } from "./fs.ts";
import { fetchOver, type ByteDuplex } from "@wasys-dev/unkernel/core/internals";
import type { KernelJitHandle } from "./jit-host.ts";
import { BootError, bundledBoot, loadKernelModule, moduleIsMemory64 } from "./load.ts";
import { pullOciImage } from "./oci.ts";
import type { Fs as PosixFs } from "./posix-fs.ts";
import { Profiler, type ProfileOptions, type ProfileReport } from "@wasys-dev/unkernel/core/internals";
import { bootWithRuntime, type AttachedRuntimeHandle } from "./runtime-adapter.ts";
import { attachOn, type AttachOptions, type Pty as TtyPty, type TtySessionSnapshot } from "@wasys-dev/unkernel/core/internals";
import type { Vsock } from "@wasys-dev/unkernel/core/internals";
import { VsockHost, execSubprocess, spawnPty } from "./vsock.ts";
import type {
	CreateKernelOptions,
	DisplayFrame,
	DisplayMode,
	DisplaySize,
	DistroImage,
	DistroInfo,
	DistroSource,
	ExecOptions,
	ExecResult,
	GpuStats,
	HostFs,
	InstanceStats,
	KernelConfig,
	KernelHandle,
	MountOptions,
	Platform,
	Pty,
	SpawnOptions,
	Subprocess,
	VkStats,
	ExitResult,
} from "./types.ts";

function parseDistroInfo(distro: DistroSource | undefined): DistroInfo | undefined {
	if (!distro) return undefined;
	if (typeof distro === "string") {
		return { name: distro, source: distro };
	}
	if (distro instanceof URL) {
		return { name: distro.pathname.split("/").pop() || "distro", source: distro.href };
	}
	if ("arch" in distro && "path" in distro && "name" in distro) {
		const img = distro as DistroImage;
		return { name: img.name, source: img.path, arch: img.arch };
	}
	return undefined;
}

export class KernelInstance implements KernelHandle {
	readonly cmdline: string;
	readonly distro: DistroInfo | undefined;
	readonly exited: Promise<ExitResult>;
	readonly output: ReadableStream<Uint8Array>;
	readonly input: WritableStream<Uint8Array | string>;
	readonly memoryMiB: number;
	readonly memory64: boolean;
	readonly display: { readonly mode: DisplayMode | null } | undefined;
	readonly evdev: InputHost | undefined;
	readonly sound: { readonly state: { rate: number; channels: number; format: "s16le" | "u8" }; readonly playing: boolean } | undefined;
	readonly gpu: { stats(): GpuStats } | undefined;
	readonly vk: { stats(): VkStats } | undefined;
	readonly vsock: VsockHost | undefined;
	readonly codeArena: CodeArenaBridge;
	readonly jit: KernelJitHandle;

	private readonly platform: Platform;
	private readonly opts: CreateKernelOptions;
	private readonly mountMgr = new MountManager();
	private readonly outputListeners = new Set<(bytes: Uint8Array) => void>();
	private readonly displayHost?: DisplayHost;
	private readonly soundHost?: SoundHost;
	private readonly commandTable: CommandTable;
	private readonly initialCommands: Array<[string, HostCommand]>;
	private profiler?: Profiler;
	private runtimeHandle?: AttachedRuntimeHandle;
	private streamController?: ReadableStreamDefaultController<Uint8Array>;
	private resolveExited!: (res: ExitResult) => void;
	private readonly startTime = performance.now();
	private compileMs: number;
	private stopped = false;
	private syscalls = 0;
	private jitBlocksCompiled = 0;
	private stdoutBytes = 0;
	private stderrBytes = 0;
	private readonly blockStats = { reads: 0, writes: 0, bytesRead: 0, bytesWritten: 0 };
	private readonly netStats = { rxPackets: 0, txPackets: 0, rxBytes: 0, txBytes: 0 };

	get mounts() {
		return this.mountMgr.mounts;
	}

	constructor(platform: Platform, opts: CreateKernelOptions, compileMs: number) {
		this.platform = platform;
		this.opts = opts;
		this.compileMs = compileMs;
		this.memoryMiB = opts.memoryMiB ?? platform.defaultMemoryMiB?.() ?? 256;
		this.memory64 = opts.memory64 ?? true;
		if (opts.zram && opts.zswap && !opts.restore) {
			throw new BootError("boot", "zram and zswap cannot both be enabled");
		}
		let cmdline = opts.cmdline ?? (opts.aslr ? "console=ttyS0 kw.aslr=1" : "console=ttyS0 kw.aslr=0");
		if (!opts.restore) {
			if (opts.zram && !cmdline.includes("kw.zram=")) {
				const zramVal = typeof opts.zram === "number" ? String(opts.zram) : "50%";
				cmdline = `${cmdline} kw.zram=${zramVal}`;
			} else if (opts.zswap && !cmdline.includes("kw.swapfile=")) {
				const zswapVal = typeof opts.zswap === "number" ? String(opts.zswap) : "100%";
				cmdline = `${cmdline} zswap.enabled=1 kw.swapfile=${zswapVal}`;
			}
		}
		this.cmdline = cmdline;
		this.distro = parseDistroInfo(opts.distro);
		this.codeArena = createCodeArenaBridge(opts.codeArena);
		this.jit = {
			stats: () => this.codeArena.jitStats(),
			caps: () => (this.codeArena.enabled ? this.codeArena.capabilities.caps : 0),
			capabilities: () => this.codeArena.capabilities,
		};

		if (opts.display) {
			this.displayHost = new DisplayHost(opts.display, opts.onDisplay);
			this.display = this.displayHost;
			this.evdev = new InputHost();
		}
		if (opts.sound) {
			this.soundHost = new SoundHost(opts.sound);
			this.sound = this.soundHost;
		}
		if (opts.gpu) {
			this.gpu = new GpuHost(opts.gpu);
		}
		if (opts.vk) {
			this.vk = new VkHost(opts.vk);
		}
		if (opts.vsock) {
			this.vsock = new VsockHost();
		}
		this.initialCommands = parseCommands(opts.commands, Boolean(this.vsock));
		this.commandTable = new CommandTable(this.vsock as unknown as Vsock | undefined, (msg) => {
			if (opts.log) opts.log(msg);
			else this.emitOutput(new TextEncoder().encode(`${msg}\n`));
		});
		if (opts.mounts) {
			if (Array.isArray(opts.mounts)) {
				for (const m of opts.mounts) {
					this.mountMgr.mount(m.path, m.fs, { readOnly: m.readOnly });
				}
			} else {
				for (const [p, entry] of Object.entries(opts.mounts)) {
					if (entry && typeof entry === "object" && "fs" in entry && (entry as { fs?: unknown }).fs) {
						const m = entry as { fs: HostFs | PosixFs; readOnly?: boolean };
						this.mountMgr.mount(p, m.fs, { readOnly: m.readOnly });
					} else {
						this.mountMgr.mount(p, entry as HostFs | PosixFs);
					}
				}
			}
		}
		if (opts.onOutput) {
			this.outputListeners.add(opts.onOutput);
		}

		this.exited = new Promise<ExitResult>((resolve) => {
			this.resolveExited = resolve;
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
	}

	emitOutput(bytes: Uint8Array): void {
		this.stdoutBytes += bytes.byteLength;
		for (const listener of this.outputListeners) {
			listener(bytes);
		}
		try {
			this.streamController?.enqueue(bytes);
		} catch {
			// Stream already closed
		}
	}

	onOutput(listener: (bytes: Uint8Array) => void): () => void {
		this.outputListeners.add(listener);
		return () => {
			this.outputListeners.delete(listener);
		};
	}

	write(data: string | Uint8Array): void {
		const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
		if (this.runtimeHandle) {
			this.runtimeHandle.write(bytes);
			return;
		}
		this.emitOutput(bytes);
	}

	attachRuntime(handle: AttachedRuntimeHandle): void {
		this.runtimeHandle = handle;
		if (this.initialCommands.length > 0) {
			this.commandTable.addAll(this.initialCommands);
		}
	}

	finishWithExit(res: ExitResult): void {
		if (!this.stopped) {
			this.stopped = true;
			this.commandTable.shutdown();
			this.profiler?.stop();
			try {
				this.streamController?.close();
			} catch {
				// ignore
			}
			this.resolveExited(res);
		}
	}

	resize(cols: number, rows: number): void {
		this.runtimeHandle?.resize(cols, rows);
	}

	updateDisplaySize(size?: DisplaySize): void {
		this.displayHost?.updateSize(size);
	}

	frame(out?: Uint8ClampedArray): DisplayFrame | null {
		return this.displayHost?.frame(out) ?? null;
	}

	async readFrame(out?: Uint8ClampedArray): Promise<DisplayFrame | null> {
		return this.frame(out);
	}

	async sync(_opts?: { timeout?: number }): Promise<boolean> {
		if (this.stopped) return false;
		if (this.vsock && this.runtimeHandle) {
			await this.commandTable.gate(() => this.exec("/bin/sync"));
		}
		return true;
	}

	async addCommand(name: string, fn: HostCommand): Promise<void> {
		return this.commandTable.add(name, fn);
	}

	async removeCommand(name: string): Promise<void> {
		return this.commandTable.remove(name);
	}

	async profile(_opts: ProfileOptions = {}): Promise<ProfileReport | undefined> {
		if (!this.profiler) {
			return undefined;
		}
		return this.profiler.report();
	}

	async snapshot(): Promise<KernelSnapshot> {
		const memBuf = this.runtimeHandle?.machine.memory.buffer;
		const maxCopyBytes = 256 * 1024 * 1024;
		const memory =
			memBuf && memBuf.byteLength <= maxCopyBytes
				? new Uint8Array(memBuf).slice()
				: new Uint8Array(0);
		return {
			version: 1,
			fingerprint: "wasys-v1",
			cpus: this.opts.cpus ?? 1,
			memory64: this.memory64,
			memory,
			monotonicMs: Math.max(0, Math.round(performance.now() - this.startTime)),
			consoleSize: 0,
			input: new Uint8Array(0),
			disks: [],
			devices: {},
		};
	}

	async attach(session: string | TtySessionSnapshot, opts?: AttachOptions): Promise<TtyPty> {
		return attachOn(this.vsock as unknown as Vsock | undefined, session, opts);
	}

	async stop(res?: { code?: number; reason?: string }): Promise<ExitResult> {
		this.commandTable.shutdown();
		if (this.runtimeHandle) {
			this.runtimeHandle.close();
			return this.exited;
		}
		if (!this.stopped) {
			this.stopped = true;
			try {
				this.streamController?.close();
			} catch {
				// ignore
			}
			this.resolveExited({
				kind: "stopped",
				code: res?.code ?? 0,
				...(res?.reason !== undefined ? { reason: res.reason } : {}),
			});
		}
		return this.exited;
	}

	recordBlockIo(delta: { reads?: number; writes?: number; bytesRead?: number; bytesWritten?: number }): void {
		this.blockStats.reads += delta.reads ?? 0;
		this.blockStats.writes += delta.writes ?? 0;
		this.blockStats.bytesRead += delta.bytesRead ?? 0;
		this.blockStats.bytesWritten += delta.bytesWritten ?? 0;
	}

	recordNetIo(delta: { rxPackets?: number; txPackets?: number; rxBytes?: number; txBytes?: number }): void {
		this.netStats.rxPackets += delta.rxPackets ?? 0;
		this.netStats.txPackets += delta.txPackets ?? 0;
		this.netStats.rxBytes += delta.rxBytes ?? 0;
		this.netStats.txBytes += delta.txBytes ?? 0;
	}

	stats(): InstanceStats {
		const arenaJit = this.codeArena.jitStats();
		const rawStats = this.codeArena.stats;
		const hits =
			typeof rawStats?.hits === "number"
				? rawStats.hits
				: typeof rawStats?.rehydrateHits === "number"
					? rawStats.rehydrateHits
					: 0;
		const misses = typeof rawStats?.misses === "number" ? rawStats.misses : 0;
		const blocksCompiled = Math.max(this.jitBlocksCompiled, arenaJit.compiled);
		return {
			uptimeMs: performance.now() - this.startTime,
			cpus: this.opts.cpus ?? 1,
			compileMs: arenaJit.compileMs > 0 ? arenaJit.compileMs : this.compileMs,
			syscalls: this.syscalls,
			jitBlocksCompiled: blocksCompiled,
			jitExecutions: 0,
			stdoutBytes: this.stdoutBytes,
			stderrBytes: this.stderrBytes,
			block: { ...this.blockStats },
			...(this.opts.net || this.netStats.rxPackets > 0 || this.netStats.txPackets > 0
				? { net: { ...this.netStats } }
				: {}),
			jit: {
				blocksCompiled,
				compileMs: arenaJit.compileMs > 0 ? arenaJit.compileMs : this.compileMs,
				indirectMisses: misses,
				directHits: hits,
			},
		};
	}

	async exec(file: string, args?: readonly string[], opts?: ExecOptions & { encoding?: "utf8" }): Promise<ExecResult<string>>;
	async exec(file: string, args: readonly string[] | undefined, opts: ExecOptions & { encoding: "buffer" }): Promise<ExecResult<Uint8Array>>;
	async exec(file: string, args: readonly string[] = [], opts: ExecOptions = {}): Promise<ExecResult<string> | ExecResult<Uint8Array>> {
		if (!this.vsock) {
			throw new BootError("boot", `exec(${file}) requires a booted vmlinux.wasm kernel instance with vsock`);
		}
		const sub = await execSubprocess(this.vsock, file, args, opts);
		const chunks: Uint8Array[] = [];
		let total = 0;
		const unsub = sub.onStdout((chunk) => {
			chunks.push(chunk);
			total += chunk.byteLength;
		});
		const code = await sub.exited;
		unsub();
		const stdoutBuf = new Uint8Array(total);
		let off = 0;
		for (const c of chunks) {
			stdoutBuf.set(c, off);
			off += c.byteLength;
		}
		if (opts.encoding === "buffer") {
			return { code, stdout: stdoutBuf, stderr: new Uint8Array(0) };
		}
		return { code, stdout: new TextDecoder().decode(stdoutBuf), stderr: "" };
	}

	async spawn(file: string | undefined, args: readonly string[] | undefined, opts: SpawnOptions & { pty: false }): Promise<Subprocess>;
	async spawn(file?: string, args?: readonly string[], opts?: SpawnOptions): Promise<Pty>;
	async spawn(file?: string, args: readonly string[] = [], opts: SpawnOptions = {}): Promise<Pty | Subprocess> {
		if (this.vsock) {
			if (opts.pty === false) {
				return execSubprocess(this.vsock, file ?? "/bin/sh", args, opts);
			}
			return spawnPty(this.vsock, file ?? "/bin/sh", args, opts);
		}
		const dataListeners = new Set<(d: Uint8Array) => void>();
		const stdoutListeners = new Set<(d: Uint8Array) => void>();
		const stderrListeners = new Set<(d: Uint8Array) => void>();

		const execPromise = file
			? this.exec(file, args, { encoding: "buffer" }).then((r) => {
				if (r.stdout.byteLength > 0) {
					for (const cb of dataListeners) cb(r.stdout);
					for (const cb of stdoutListeners) cb(r.stdout);
				}
				if (r.stderr.byteLength > 0) {
					for (const cb of dataListeners) cb(r.stderr);
					for (const cb of stderrListeners) cb(r.stderr);
				}
				return r.code;
			})
			: Promise.resolve(0);

		if (opts.pty === false) {
			const sub: Subprocess = {
				exited: execPromise,
				write: (d) => this.write(d),
				closeStdin: () => {},
				kill: () => {
					void this.stop();
				},
				onStdout: (cb) => {
					stdoutListeners.add(cb);
					return () => stdoutListeners.delete(cb);
				},
				onStderr: (cb) => {
					stderrListeners.add(cb);
					return () => stderrListeners.delete(cb);
				},
			};
			return sub;
		}

		const pty: Pty = {
			exited: execPromise,
			write: (d) => this.write(d),
			resize: (c, r) => this.resize(c, r),
			kill: () => {
				void this.stop();
			},
			onData: (cb) => {
				dataListeners.add(cb);
				return () => dataListeners.delete(cb);
			},
		};
		return pty;
	}

	async mount(path: string, fs: HostFs | PosixFs, opts?: MountOptions): Promise<void> {
		this.mountMgr.mount(path, fs, opts);
	}

	async umount(path: string): Promise<void> {
		this.mountMgr.umount(path);
	}

	async connect(port: number, opts: { signal?: AbortSignal } = {}): Promise<ByteDuplex> {
		if (!this.vsock) {
			throw new Error("vsock is disabled on this KernelInstance");
		}
		const conn = await this.vsock.connect(port);
		let closed = false;
		const readable = new ReadableStream<Uint8Array>({
			start(controller) {
				conn.onData((data) => controller.enqueue(data));
				conn.onClose(() => {
					if (!closed) {
						closed = true;
						try {
							controller.close();
						} catch {}
					}
				});
				opts.signal?.addEventListener("abort", () => {
					if (!closed) {
						closed = true;
						conn.close();
						try {
							controller.error(opts.signal?.reason ?? new Error("aborted"));
						} catch {}
					}
				}, { once: true });
			},
			cancel() {
				closed = true;
				conn.close();
			},
		});
		const writable = new WritableStream<Uint8Array>({
			write(chunk) {
				conn.write(chunk);
			},
			close() {
				conn.close();
			},
			abort() {
				conn.close();
			},
		});
		return { readable, writable };
	}

	fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
		return fetchOver((port, opts) => this.connect(port, opts), input, init);
	}
}

export class Kernel {
	readonly opts: KernelConfig;

	constructor(opts: KernelConfig = {}) {
		this.opts = opts;
	}

	boot(platform: Platform, overrides: KernelConfig = {}): Promise<KernelInstance> {
		return createKernelOn(platform, { ...this.opts, ...overrides });
	}
}

export async function createKernelOn(platform: Platform, opts: KernelConfig = {}): Promise<KernelInstance> {
	if (opts.signal?.aborted) {
		throw new BootError("aborted", "Kernel boot aborted");
	}
	const t0 = performance.now();

	let resolvedOpts: CreateKernelOptions =
		opts.initrd === null ? { ...opts, initrd: undefined } : (opts as CreateKernelOptions);
	if (opts.oci) {
		const ociSpec = typeof opts.oci === "string" ? { reference: opts.oci } : opts.oci;
		const { reference, mountPath = "/", readOnly, ...pullOpts } = ociSpec;
		const pulled = await pullOciImage(reference, pullOpts);
		let mergedMounts: CreateKernelOptions["mounts"];
		if (Array.isArray(opts.mounts)) {
			mergedMounts = [{ path: mountPath, fs: pulled.fs, readOnly }, ...opts.mounts];
		} else {
			const record: Record<string, HostFs> = { [mountPath]: pulled.fs };
			if (opts.mounts) {
				Object.assign(record, opts.mounts);
			}
			mergedMounts = record;
		}
		resolvedOpts = {
			...resolvedOpts,
			cmdline: opts.cmdline ?? pulled.plan.cmdline,
			mounts: mergedMounts,
		};
	}

	const kernelSrc = resolvedOpts.kernel ?? opts.module;
	if (kernelSrc) {
		const mod = await loadKernelModule(kernelSrc, {
			readFile: platform.readFile,
			signal: resolvedOpts.signal,
		});
		const bundled = bundledBoot(mod);
		const detectedMem64 = moduleIsMemory64(mod);
		resolvedOpts = {
			...resolvedOpts,
			kernel: mod,
			cmdline: resolvedOpts.cmdline ?? bundled.cmdline,
			initrd: opts.initrd === null ? undefined : (resolvedOpts.initrd ?? bundled.initrd),
			memory64: resolvedOpts.memory64 ?? detectedMem64,
		};
	}

	const compileMs = performance.now() - t0;
	const vm = new KernelInstance(platform, resolvedOpts, compileMs);
	if (resolvedOpts.runtime) {
		const runtimeMod = resolvedOpts.runtime;
		if (resolvedOpts.distro && (!resolvedOpts.disks || resolvedOpts.disks.length === 0)) {
			let distroPath: string | undefined;
			if (typeof resolvedOpts.distro === "string") {
				distroPath = resolvedOpts.distro;
			} else if (resolvedOpts.distro instanceof URL) {
				distroPath = resolvedOpts.distro.protocol === "file:" ? resolvedOpts.distro.pathname : resolvedOpts.distro.href;
			} else if (
				typeof resolvedOpts.distro === "object" &&
				"path" in resolvedOpts.distro &&
				typeof (resolvedOpts.distro as DistroImage).path === "string"
			) {
				distroPath = (resolvedOpts.distro as DistroImage).path;
			}
			if (distroPath) {
				try {
					if (distroPath.startsWith("http://") || distroPath.startsWith("https://")) {
						const disk = await openHttpDisk(distroPath);
						resolvedOpts = { ...resolvedOpts, disks: [disk] };
					} else if (platform.openDisk) {
						const disk = await platform.openDisk(distroPath, { readOnly: true });
						resolvedOpts = { ...resolvedOpts, disks: [disk] };
					}
				} catch {
					// If distro is a name rather than a reachable local file or HTTP Range URL, leave disks unchanged.
				}
			}
		}
		const mountMgr = new MountManager();
		for (const [p, entry] of vm.mounts) {
			mountMgr.mount(p, entry.fs, { readOnly: entry.readOnly });
		}
		const runtimeOpts =
			resolvedOpts.cmdline === undefined && (resolvedOpts.zram || resolvedOpts.zswap || resolvedOpts.aslr)
				? { ...resolvedOpts, cmdline: vm.cmdline }
				: resolvedOpts;
		const handle = await bootWithRuntime(
			runtimeMod,
			runtimeOpts,
			mountMgr,
			vm.codeArena,
			(bytes) => vm.emitOutput(bytes),
			(res) => vm.finishWithExit(res),
			{
				display: vm.display as DisplayHost | undefined,
				input: vm.evdev,
				gpu: vm.gpu as GpuHost | undefined,
				sound: vm.sound as SoundHost | undefined,
				vsock: vm.vsock,
				createNetBackend: platform.createNetBackend ? () => platform.createNetBackend!() as never : undefined,
				onBlockStats: (d) => vm.recordBlockIo(d),
				onNetStats: (d) => vm.recordNetIo(d),
			},
		);
		vm.attachRuntime(handle);
	}
	return vm;
}

export { MemFs, MountManager };
