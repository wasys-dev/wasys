import { DisplayHost, InputHost, SoundHost, createCodeArenaBridge, type CodeArenaBridge } from "./devices.ts";
import { MemFs, MountManager } from "./fs.ts";
import { BootError, loadKernelModule } from "./load.ts";
import type {
	CreateKernelOptions,
	DisplayFrame,
	DisplayMode,
	DisplaySize,
	DistroInfo,
	ExecOptions,
	ExecResult,
	ExitResult,
	HostFs,
	InstanceStats,
	KernelArch,
	KernelInstance,
	MountOptions,
	Platform,
	Pty,
	SpawnOptions,
	Subprocess,
} from "./types.ts";

class WasysKernelInstance implements KernelInstance {
	readonly cmdline: string;
	readonly distro: DistroInfo | undefined;
	readonly exited: Promise<ExitResult>;
	readonly output: ReadableStream<Uint8Array>;
	readonly memoryMiB: number;
	readonly memory64: boolean;
	readonly arch: KernelArch;
	readonly display: { readonly mode: DisplayMode | null } | undefined;
	readonly evdev: InputHost | undefined;
	readonly sound: { readonly state: { rate: number; channels: number; format: "s16le" | "u8" }; readonly playing: boolean } | undefined;
	readonly codeArena: CodeArenaBridge;

	private readonly platform: Platform;
	private readonly opts: CreateKernelOptions;
	private readonly mountMgr = new MountManager();
	private readonly outputListeners = new Set<(bytes: Uint8Array) => void>();
	private readonly displayHost?: DisplayHost;
	private readonly soundHost?: SoundHost;
	private streamController?: ReadableStreamDefaultController<Uint8Array>;
	private resolveExited!: (res: ExitResult) => void;
	private readonly startTime = performance.now();
	private compileMs: number;
	private stopped = false;
	private syscalls = 0;
	private jitBlocksCompiled = 0;
	private jitExecutions = 0;
	private jitIndirectMisses = 0;
	private jitDirectHits = 0;
	private stdoutBytes = 0;
	private stderrBytes = 0;

	get mounts() {
		return this.mountMgr.mounts;
	}

	constructor(platform: Platform, opts: CreateKernelOptions, compileMs: number) {
		this.platform = platform;
		this.opts = opts;
		this.compileMs = compileMs;
		this.arch = opts.arch ?? "wasm";
		this.memoryMiB = opts.memoryMiB ?? platform.defaultMemoryMiB?.() ?? 256;
		this.memory64 = opts.memory64 ?? this.arch !== "wasm";
		this.cmdline = opts.cmdline ?? (opts.aslr ? "console=ttyS0 kw.aslr=1" : "console=ttyS0 kw.aslr=0");
		this.distro = typeof opts.distro === "string" ? { name: opts.distro, source: opts.distro } : undefined;
		this.codeArena = createCodeArenaBridge(opts.codeArena);

		if (opts.display) {
			this.displayHost = new DisplayHost(opts.display, opts.onDisplay);
			this.display = this.displayHost;
			this.evdev = new InputHost();
		}
		if (opts.sound) {
			this.soundHost = new SoundHost(opts.sound);
			this.sound = this.soundHost;
		}
		if (opts.mounts) {
			if (Array.isArray(opts.mounts)) {
				for (const m of opts.mounts) {
					this.mountMgr.mount(m.path, m.fs, { readOnly: m.readOnly });
				}
			} else {
				for (const [p, fs] of Object.entries(opts.mounts)) {
					this.mountMgr.mount(p, fs);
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
		this.emitOutput(bytes);
	}

	resize(_cols: number, _rows: number): void {}

	updateDisplaySize(size?: DisplaySize): void {
		this.displayHost?.updateSize(size);
	}

	frame(out?: Uint8ClampedArray): DisplayFrame | null {
		return this.displayHost?.frame(out) ?? null;
	}

	async stop(): Promise<ExitResult> {
		if (!this.stopped) {
			this.stopped = true;
			try {
				this.streamController?.close();
			} catch {
				// ignore
			}
			this.resolveExited({ kind: "stopped", code: 0 });
		}
		return this.exited;
	}

	stats(): InstanceStats {
		return {
			uptimeMs: performance.now() - this.startTime,
			cpus: this.opts.cpus ?? 1,
			compileMs: this.compileMs,
			syscalls: this.syscalls,
			jitBlocksCompiled: this.jitBlocksCompiled,
			jitExecutions: this.jitExecutions,
			stdoutBytes: this.stdoutBytes,
			stderrBytes: this.stderrBytes,
			block: { reads: 0, writes: 0, bytesRead: 0, bytesWritten: 0 },
			jit: {
				blocksCompiled: this.jitBlocksCompiled,
				compileMs: this.compileMs,
				indirectMisses: this.jitIndirectMisses,
				directHits: this.jitDirectHits,
			},
		};
	}

	async exec(file: string, args?: readonly string[], opts?: ExecOptions & { encoding?: "utf8" }): Promise<ExecResult<string>>;
	async exec(file: string, args: readonly string[] | undefined, opts: ExecOptions & { encoding: "buffer" }): Promise<ExecResult<Uint8Array>>;
	async exec(file: string, args: readonly string[] = [], opts: ExecOptions = {}): Promise<ExecResult<string> | ExecResult<Uint8Array>> {
		const recordStats = (s: { blocksCompiled: number; compileMs: number; indirectMisses: number; directHits: number; syscalls: number }) => {
			this.jitExecutions++;
			this.jitBlocksCompiled += s.blocksCompiled;
			this.compileMs += s.compileMs;
			this.jitIndirectMisses += s.indirectMisses;
			this.jitDirectHits += s.directHits;
			this.syscalls += s.syscalls;
		};
		if (this.arch !== "wasm" && this.platform.execHostElf) {
			const jitOpts = typeof this.opts.jit === "object" ? this.opts.jit : undefined;
			const res = await this.platform.execHostElf(this.arch, file, [file, ...args], [], jitOpts, recordStats);
			this.stdoutBytes += res.stdout.byteLength;
			this.stderrBytes += res.stderr.byteLength;
			if (res.stdout.byteLength > 0) this.emitOutput(res.stdout);
			if (opts.encoding === "buffer") {
				return res;
			}
			const dec = new TextDecoder();
			return {
				code: res.code,
				stdout: dec.decode(res.stdout),
				stderr: dec.decode(res.stderr),
			};
		}

		// Check if `file` resolves in a mounted HostFs (e.g., MemFs or nodeFs)
		const resolved = this.mountMgr.resolve(file);
		if (resolved && this.arch !== "wasm" && this.platform.execHostElf) {
			const bytes = await resolved.fs.readFile(resolved.relPath);
			const jitOpts = typeof this.opts.jit === "object" ? this.opts.jit : undefined;
			const res = await this.platform.execHostElf(this.arch, bytes, [file, ...args], [], jitOpts, recordStats);
			if (opts.encoding === "buffer") return res;
			const dec = new TextDecoder();
			return { code: res.code, stdout: dec.decode(res.stdout), stderr: dec.decode(res.stderr) };
		}

		throw new BootError("boot", `exec(${file}) requires arch != "wasm" with host ELF runner or a booted vmlinux.wasm instance`);
	}

	async spawn(file: string | undefined, args: readonly string[] | undefined, opts: SpawnOptions & { pty: false }): Promise<Subprocess>;
	async spawn(file?: string, args?: readonly string[], opts?: SpawnOptions): Promise<Pty>;
	async spawn(file?: string, args: readonly string[] = [], opts: SpawnOptions = {}): Promise<Pty | Subprocess> {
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

	async mount(path: string, fs: HostFs, opts?: MountOptions): Promise<void> {
		this.mountMgr.mount(path, fs, opts);
	}

	async umount(path: string): Promise<void> {
		this.mountMgr.umount(path);
	}
}

export async function createKernelOn(platform: Platform, opts: CreateKernelOptions = {}): Promise<KernelInstance> {
	if (opts.signal?.aborted) {
		throw new BootError("aborted", "Kernel boot aborted");
	}
	const t0 = performance.now();
	const arch = opts.arch ?? "wasm";

	if (arch === "wasm" && opts.kernel && opts.kernel !== "jit") {
		await loadKernelModule(opts.kernel, {
			readFile: platform.readFile,
			signal: opts.signal,
		});
	}

	const compileMs = performance.now() - t0;
	const instance = new WasysKernelInstance(platform, opts, compileMs);

	const jitCfg = typeof opts.jit === "object" ? opts.jit : undefined;
	if (jitCfg?.elf && arch !== "wasm" && platform.execHostElf) {
		const elfSrc = jitCfg.elf;
		const elfArg = elfSrc instanceof URL ? elfSrc.pathname : elfSrc;
		const res = await platform.execHostElf(
			arch,
			elfArg,
			jitCfg.argv ?? ["guest"],
			jitCfg.env ?? [],
			jitCfg,
		);
		if (res.stdout.byteLength > 0) instance.emitOutput(res.stdout);
		void instance.stop();
	}

	return instance;
}

export { MemFs, MountManager };
