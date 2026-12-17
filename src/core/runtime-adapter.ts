import type { CodeArenaBridge } from "./devices.ts";
import type { MountManager } from "./fs.ts";
import type { CreateKernelOptions, ExitResult, HostFs } from "./types.ts";

export interface RuntimeConsoleDevice {
	resize?(columns: number, rows: number): void;
	plugin?: unknown;
}

export interface RuntimeMachine {
	readonly memory: WebAssembly.Memory;
	readonly bootConsole: ReadableStream<Uint8Array>;
	readonly closed: Promise<void>;
	close(): void;
}

export interface BootMachineLikeOptions {
	cpus: number;
	args?: readonly string[];
	plugins?: readonly unknown[];
	workerImportProviders?: readonly unknown[];
	onWorkerMessage?: (provider: string, message: unknown) => void;
	initcpio?: ArrayBufferView | PromiseLike<ArrayBufferView>;
}

/**
 * Duck-typed interface matching `@wasys-dev/kernel`'s runtime exports so `wasys`
 * remains strictly MIT without bundling or importing any GPL kernel source.
 */
export interface KernelRuntimeModule {
	bootMachine?(options: BootMachineLikeOptions): Promise<RuntimeMachine>;
	boot?(options: BootMachineLikeOptions): Promise<RuntimeMachine>;
	consoleDevice?(
		input: ReadableStream<Uint8Array> | null,
		output: WritableStream<Uint8Array> | null,
	): RuntimeConsoleDevice;
	fileSystemDevice?(fs: HostFs, opts?: { mountPath?: string; readOnly?: boolean }): unknown;
	blockDevice?(storage: unknown): unknown;
	entropyDevice?(): unknown;
	gpuDevice?(opts?: unknown): unknown;
	soundDevice?(opts?: unknown): unknown;
	inputDevice?(opts?: unknown): unknown;
	vsockDevice?(opts?: unknown): unknown;
	ethernetDevice?(opts?: unknown): unknown;
	framebufferPlugin?(opts?: unknown): unknown;
}

export interface AttachedRuntimeHandle {
	readonly machine: RuntimeMachine;
	write(bytes: Uint8Array): void;
	resize(cols: number, rows: number): void;
	close(): void;
}

async function resolveInitcpio(
	initcpio: CreateKernelOptions["initcpio"] | CreateKernelOptions["initrd"],
): Promise<ArrayBufferView | undefined> {
	if (!initcpio) return undefined;
	if (initcpio instanceof Uint8Array || ArrayBuffer.isView(initcpio)) {
		return initcpio;
	}
	if (initcpio instanceof ArrayBuffer) {
		return new Uint8Array(initcpio);
	}
	if (typeof (initcpio as PromiseLike<unknown>).then === "function") {
		const awaited = await (initcpio as PromiseLike<unknown>);
		if (awaited instanceof Uint8Array || ArrayBuffer.isView(awaited)) {
			return awaited as ArrayBufferView;
		}
		if (awaited instanceof ArrayBuffer) {
			return new Uint8Array(awaited);
		}
		if (typeof Response !== "undefined" && awaited instanceof Response) {
			return new Uint8Array(await awaited.arrayBuffer());
		}
	}
	if (typeof Response !== "undefined" && initcpio instanceof Response) {
		return new Uint8Array(await initcpio.arrayBuffer());
	}
	return undefined;
}

export async function bootWithRuntime(
	runtime: KernelRuntimeModule,
	opts: CreateKernelOptions,
	mountMgr: MountManager,
	codeArena: CodeArenaBridge,
	emitOutput: (bytes: Uint8Array) => void,
	onExit: (res: ExitResult) => void,
): Promise<AttachedRuntimeHandle> {
	const bootFn = runtime.bootMachine ?? runtime.boot;
	if (!bootFn) {
		throw new Error("KernelRuntimeModule must export bootMachine() or boot()");
	}

	let stdinController: ReadableStreamDefaultController<Uint8Array> | undefined;
	const stdinStream = new ReadableStream<Uint8Array>({
		start(controller) {
			stdinController = controller;
		},
	});
	const stdoutStream = new WritableStream<Uint8Array>({
		write(chunk) {
			if (chunk && chunk.byteLength > 0) {
				emitOutput(new Uint8Array(chunk));
			}
		},
	});

	const plugins: unknown[] = [];
	const consoleDev = runtime.consoleDevice?.(stdinStream, stdoutStream);
	if (consoleDev) {
		plugins.push(consoleDev.plugin ?? consoleDev);
		if (opts.consoleSize) {
			consoleDev.resize?.(opts.consoleSize.cols, opts.consoleSize.rows);
		}
	}
	if (runtime.entropyDevice) {
		plugins.push(runtime.entropyDevice());
	}
	if (runtime.fileSystemDevice) {
		for (const [mountPath, entry] of mountMgr.mounts) {
			plugins.push(runtime.fileSystemDevice(entry.fs, { mountPath, readOnly: entry.readOnly }));
		}
	}
	if (opts.disks && runtime.blockDevice) {
		for (const disk of opts.disks) {
			plugins.push(runtime.blockDevice(disk));
		}
	}
	if (opts.gpu && runtime.gpuDevice) {
		plugins.push(runtime.gpuDevice(typeof opts.gpu === "object" ? opts.gpu : undefined));
	}
	if (opts.sound && runtime.soundDevice) {
		plugins.push(runtime.soundDevice(typeof opts.sound === "object" ? opts.sound : undefined));
	}
	if (opts.display && runtime.framebufferPlugin) {
		plugins.push(runtime.framebufferPlugin(typeof opts.display === "object" ? opts.display : undefined));
	}
	if (opts.display && runtime.inputDevice) {
		plugins.push(runtime.inputDevice());
	}
	if (opts.vsock && runtime.vsockDevice) {
		plugins.push(runtime.vsockDevice());
	}
	if (opts.net && runtime.ethernetDevice) {
		plugins.push(runtime.ethernetDevice(opts.net));
	}

	const cmdArgs = opts.cmdline ? opts.cmdline.split(/\s+/).filter(Boolean) : [];
	const initcpio = await resolveInitcpio(opts.initcpio ?? opts.initrd);

	const machine = await bootFn({
		cpus: opts.cpus ?? 1,
		args: cmdArgs.length > 0 ? cmdArgs : undefined,
		plugins: plugins.length > 0 ? plugins : undefined,
		workerImportProviders: opts.workerImportProviders,
		onWorkerMessage: (provider: string, message: unknown) => {
			if (
				codeArena.enabled &&
				typeof message === "object" &&
				message !== null &&
				(message as { type?: unknown }).type === "code_cache_stats"
			) {
				const stats = (message as { stats?: unknown }).stats;
				if (typeof stats === "object" && stats !== null) {
					codeArena.stats = stats as Record<string, unknown>;
				}
			}
			opts.onWorkerMessage?.(provider, message);
		},
		initcpio,
	});

	let closedByCaller = false;

	// Drain bootConsole asynchronously into emitOutput
	void (async () => {
		try {
			const reader = machine.bootConsole.getReader();
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value && value.byteLength > 0) {
					emitOutput(value);
				}
			}
		} catch {
			// Stream closed or cancelled during shutdown
		}
	})();

	void machine.closed.then(
		() => {
			onExit({ kind: closedByCaller ? "stopped" : "halt", code: 0 });
		},
		(err) => {
			onExit({
				kind: "panic",
				code: 1,
				reason: err instanceof Error ? err.message : String(err),
			});
		},
	);

	return {
		machine,
		write(bytes: Uint8Array): void {
			try {
				stdinController?.enqueue(new Uint8Array(bytes));
			} catch {
				// Input stream already closed
			}
		},
		resize(cols: number, rows: number): void {
			consoleDev?.resize?.(cols, rows);
		},
		close(): void {
			closedByCaller = true;
			try {
				stdinController?.close();
			} catch {
				// Already closed
			}
			machine.close();
		},
	};
}
