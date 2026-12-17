import type { CodeArenaBridge, DisplayHost, GpuHost, InputHost, SoundHost } from "./devices.ts";
import type { MountManager } from "./fs.ts";
import type { CreateKernelOptions, ExitResult, HostFs } from "./types.ts";
import type { RuntimeVsockDevice, VsockHost } from "./vsock.ts";

export interface KernelFSAdapterHandle {
	readonly path: string;
}

export interface KernelFSAttributes {
	mode: number;
	size: bigint;
	mtime?: { seconds: bigint; nanoseconds: number };
}

export interface KernelFSDirectoryEntry {
	name: string;
	node: string;
	type?: "file" | "directory" | "symlink";
}

export interface KernelFSContract {
	readonly root: string;
	lookup(parent: string, name: string): Promise<string | undefined>;
	getattr(node: string): Promise<KernelFSAttributes>;
	setattr?(node: string, attrs: { size?: bigint }): Promise<KernelFSAttributes>;
	mkdir?(parent: string, name: string): Promise<string>;
	unlink?(parent: string, name: string): Promise<void>;
	rmdir?(parent: string, name: string): Promise<void>;
	rename?(oldParent: string, oldName: string, newParent: string, newName: string): Promise<void>;
	open?(node: string): Promise<KernelFSAdapterHandle>;
	create?(parent: string, name: string): Promise<{ node: string; handle: KernelFSAdapterHandle }>;
	read?(node: string, handle: KernelFSAdapterHandle, offset: bigint, length: number): Promise<Uint8Array>;
	write?(node: string, handle: KernelFSAdapterHandle, offset: bigint, data: Uint8Array): Promise<number>;
	flush?(): Promise<void>;
	fsync?(): Promise<void>;
	release?(): Promise<void>;
	opendir?(node: string): Promise<KernelFSAdapterHandle>;
	readdir?(node: string): Promise<KernelFSDirectoryEntry[]>;
	releasedir?(): Promise<void>;
}

function joinChildPath(parent: string, name: string): string {
	const clean = name.replace(/^\/+|\/+$/g, "");
	if (!clean || clean === ".") return parent || "/";
	return parent === "/" ? `/${clean}` : `${parent.replace(/\/+$/, "")}/${clean}`;
}

function makeReadOnlyFsError(): Error {
	const err = new Error("Read-only filesystem") as Error & { code?: string };
	err.code = "EROFS";
	return err;
}

/**
 * Adapts a `wasys` `HostFs` (such as `MemFs` or `nodeFs`) to `@wasys-dev/kernel`'s
 * `virtio-fs` `FS<string, handle>` contract.
 */
export function adaptHostFsToKernelFS(hostFs: HostFs, readOnly = false): KernelFSContract {
	const getattr = async (node: string): Promise<KernelFSAttributes> => {
		const st = await hostFs.stat(node);
		const mode =
			st.type === "dir"
				? 0o040755
				: st.type === "symlink"
					? 0o120777
					: readOnly
						? 0o100444
						: 0o100644;
		const mtimeMs = st.mtimeMs ?? Date.now();
		return {
			mode,
			size: BigInt(st.size ?? 0),
			mtime: { seconds: BigInt(Math.floor(mtimeMs / 1000)), nanoseconds: (mtimeMs % 1000) * 1_000_000 },
		};
	};

	const base: KernelFSContract = {
		root: "/",
		async lookup(parent: string, name: string): Promise<string | undefined> {
			const child = joinChildPath(parent, name);
			try {
				await hostFs.stat(child);
				return child;
			} catch {
				return undefined;
			}
		},
		getattr,
		async open(node: string): Promise<KernelFSAdapterHandle> {
			await hostFs.stat(node);
			return { path: node };
		},
		async read(node: string, _handle: KernelFSAdapterHandle, offset: bigint, length: number): Promise<Uint8Array> {
			const data = await hostFs.readFile(node);
			const start = Math.max(0, Math.min(data.byteLength, Number(offset)));
			const end = Math.max(start, Math.min(data.byteLength, start + Math.max(0, length)));
			return new Uint8Array(data.subarray(start, end));
		},
		async release(): Promise<void> {},
		async opendir(node: string): Promise<KernelFSAdapterHandle> {
			await hostFs.stat(node);
			return { path: node };
		},
		async readdir(node: string): Promise<KernelFSDirectoryEntry[]> {
			const names = await hostFs.readdir(node);
			const out: KernelFSDirectoryEntry[] = [];
			for (const name of names) {
				const child = joinChildPath(node, name);
				let type: KernelFSDirectoryEntry["type"];
				try {
					const st = await hostFs.stat(child);
					type = st.type === "dir" ? "directory" : st.type === "symlink" ? "symlink" : "file";
				} catch {
					type = undefined;
				}
				out.push({ name, node: child, type });
			}
			return out;
		},
		async releasedir(): Promise<void> {},
	};

	if (!readOnly) {
		base.setattr = async (node: string, attrs: { size?: bigint }): Promise<KernelFSAttributes> => {
			if (attrs.size !== undefined && hostFs.writeFile) {
				const targetLen = Math.max(0, Number(attrs.size));
				let prev: Uint8Array;
				try {
					prev = await hostFs.readFile(node);
				} catch {
					prev = new Uint8Array(0);
				}
				const next = new Uint8Array(targetLen);
				next.set(prev.subarray(0, Math.min(prev.byteLength, targetLen)));
				await hostFs.writeFile(node, next);
			}
			return getattr(node);
		};
		base.mkdir = async (parent: string, name: string): Promise<string> => {
			if (!hostFs.mkdir) throw makeReadOnlyFsError();
			const child = joinChildPath(parent, name);
			await hostFs.mkdir(child, { recursive: false });
			return child;
		};
		base.unlink = async (parent: string, name: string): Promise<void> => {
			if (!hostFs.unlink) throw makeReadOnlyFsError();
			await hostFs.unlink(joinChildPath(parent, name));
		};
		base.rmdir = async (parent: string, name: string): Promise<void> => {
			if (!hostFs.unlink) throw makeReadOnlyFsError();
			await hostFs.unlink(joinChildPath(parent, name));
		};
		base.rename = async (oldParent: string, oldName: string, newParent: string, newName: string): Promise<void> => {
			if (!hostFs.rename) throw makeReadOnlyFsError();
			await hostFs.rename(joinChildPath(oldParent, oldName), joinChildPath(newParent, newName));
		};
		base.create = async (parent: string, name: string): Promise<{ node: string; handle: KernelFSAdapterHandle }> => {
			if (!hostFs.writeFile) throw makeReadOnlyFsError();
			const child = joinChildPath(parent, name);
			await hostFs.writeFile(child, new Uint8Array(0));
			return { node: child, handle: { path: child } };
		};
		base.write = async (node: string, _handle: KernelFSAdapterHandle, offset: bigint, data: Uint8Array): Promise<number> => {
			if (!hostFs.writeFile) throw makeReadOnlyFsError();
			const off = Math.max(0, Number(offset));
			let prev: Uint8Array;
			try {
				prev = await hostFs.readFile(node);
			} catch {
				prev = new Uint8Array(0);
			}
			const nextLen = Math.max(prev.byteLength, off + data.byteLength);
			const next = new Uint8Array(nextLen);
			next.set(prev);
			next.set(data, off);
			await hostFs.writeFile(node, next);
			return data.byteLength;
		};
		base.flush = async (): Promise<void> => {};
		base.fsync = async (): Promise<void> => {};
	}

	return base;
}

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
	ethernetNetwork?(): { addPort(receive: (frame: Uint8Array) => void | PromiseLike<void>): { send(frame: Uint8Array): Promise<void>; close(): void }; close(): void };
	ethernetDevice?(network: unknown, opts?: unknown): unknown;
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

export interface RuntimeDeviceHosts {
	display?: DisplayHost;
	input?: InputHost;
	gpu?: GpuHost;
	sound?: SoundHost;
	vsock?: VsockHost;
}

export async function bootWithRuntime(
	runtime: KernelRuntimeModule,
	opts: CreateKernelOptions,
	mountMgr: MountManager,
	codeArena: CodeArenaBridge,
	emitOutput: (bytes: Uint8Array) => void,
	onExit: (res: ExitResult) => void,
	devices?: RuntimeDeviceHosts,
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
			const tag = mountPath === "/" ? "root" : mountPath.replace(/^\/+|\/+$/g, "").replace(/[^a-zA-Z0-9._-]+/g, "_") || "fs";
			const adapted = adaptHostFsToKernelFS(entry.fs, entry.readOnly);
			plugins.push(runtime.fileSystemDevice(adapted as unknown as HostFs, { tag, mountPath, readOnly: entry.readOnly } as { mountPath?: string; readOnly?: boolean }));
		}
	}
	if (opts.disks && runtime.blockDevice) {
		for (const disk of opts.disks) {
			plugins.push(runtime.blockDevice(disk));
		}
	}
	if (opts.gpu && runtime.gpuDevice) {
		const gpuCfg = typeof opts.gpu === "object" ? opts.gpu : {};
		plugins.push(runtime.gpuDevice({
			...gpuCfg,
			onFlush: (ev: { width?: number; height?: number; pixels?: Uint8Array }) => {
				devices?.gpu?.submitFrame();
				if (ev?.pixels && ev.width && ev.height) {
					devices?.display?.pushFrame({
						width: ev.width,
						height: ev.height,
						data: new Uint8ClampedArray(ev.pixels),
					});
				}
			},
		}));
	}
	if (opts.sound && runtime.soundDevice) {
		const soundCfg = typeof opts.sound === "object" ? opts.sound : {};
		plugins.push(runtime.soundDevice({
			...soundCfg,
			onPcm: (_fmt: unknown, pcm: Uint8Array) => {
				if (pcm) devices?.sound?.push(pcm);
			},
		}));
	}
	let unsubInput: (() => void) | undefined;
	if (opts.display && runtime.framebufferPlugin) {
		let fbInfo: { width: number; height: number } | undefined;
		const pushFbState = (info: { width: number; height: number } | undefined, state: unknown) => {
			if (!info || !devices?.display || typeof state !== "object" || state === null) return;
			const readPixels = (state as { readPixels?: () => Uint8Array | undefined }).readPixels;
			const pixels = readPixels?.call(state);
			if (pixels && pixels.byteLength >= info.width * info.height * 4) {
				devices.display.pushFrame({
					width: info.width,
					height: info.height,
					data: new Uint8ClampedArray(pixels),
				});
			}
		};
		const fbOpts = {
			onRegister: (info: { width: number; height: number }, state: unknown) => {
				fbInfo = { width: info.width, height: info.height };
				pushFbState(fbInfo, state);
			},
			onFlush: (_rect: unknown, state: unknown) => {
				pushFbState(fbInfo, state);
			},
		};
		plugins.push(runtime.framebufferPlugin(fbOpts));
	}
	if (opts.display && runtime.inputDevice) {
		const inputDev = runtime.inputDevice() as {
			sendEvents?: (events: Array<{ type: number; code: number; value: number }>) => void;
			sendEvent?: (ev: { type: number; code: number; value: number }) => void;
		} | undefined;
		if (inputDev) {
			plugins.push(inputDev);
			if (devices?.input) {
				unsubInput = devices.input.onEvent((ev) => {
					const batch: Array<{ type: number; code: number; value: number }> = [];
					if (ev.kind === "key") {
						batch.push({ type: 1, code: ev.args[0] ?? 0, value: ev.args[1] ?? 0 });
					} else if (ev.kind === "mouseMove") {
						batch.push({ type: 2, code: 0, value: ev.args[0] ?? 0 });
						batch.push({ type: 2, code: 1, value: ev.args[1] ?? 0 });
					} else if (ev.kind === "mouseButton") {
						batch.push({ type: 1, code: ev.args[0] ?? 0, value: ev.args[1] ?? 0 });
					} else if (ev.kind === "wheel") {
						batch.push({ type: 2, code: 8, value: ev.args[0] ?? 0 });
					}
					if (batch.length === 0) return;
					batch.push({ type: 0, code: 0, value: 0 });
					if (inputDev.sendEvents) {
						inputDev.sendEvents(batch);
					} else if (inputDev.sendEvent) {
						for (const item of batch) inputDev.sendEvent(item);
					}
				});
			}
		}
	}
	let vsockDev: RuntimeVsockDevice | undefined;
	if (opts.vsock && runtime.vsockDevice) {
		vsockDev = runtime.vsockDevice() as RuntimeVsockDevice | undefined;
		if (vsockDev) {
			plugins.push(vsockDev);
			devices?.vsock?.attachDevice(vsockDev);
		}
	}
	let ethNet: { close(): void } | undefined;
	if (opts.net && runtime.ethernetDevice) {
		if (runtime.ethernetNetwork) {
			ethNet = runtime.ethernetNetwork();
			plugins.push(runtime.ethernetDevice(ethNet));
		} else {
			plugins.push(runtime.ethernetDevice(opts.net));
		}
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
			unsubInput?.();
			try {
				vsockDev?.close?.();
			} catch {
				// ignore
			}
			try {
				ethNet?.close();
			} catch {
				// ignore
			}
			try {
				stdinController?.close();
			} catch {
				// Already closed
			}
			machine.close();
		},
	};
}
