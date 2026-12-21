import { CommandError, CommandTable, MemoryFs, parseCommands, type FsTree, type HostCommand, type KernelSnapshot, type KernelTransport } from "@wasys-dev/unkernel/core/internals";
import { DisplayHost, GpuHost, InputHost, SoundHost, SoundInHost, VkHost, createCodeArenaBridge, type CodeArenaBridge } from "./devices.ts";
import { openHttpDisk } from "./disk.ts";
import { MemFs, MountManager } from "./fs.ts";
import { fetchOver, type ByteDuplex } from "@wasys-dev/unkernel/core/internals";
import type { KernelJitHandle } from "./jit-host.ts";
import { BootError, bundledBoot, loadKernelImage, moduleIsMemory64 } from "./load.ts";
import { pullOciImage } from "./oci.ts";
import type { Fs as PosixFs } from "./posix-fs.ts";
import { processSignal } from "./process-signal.ts";
import { Profiler, type ProfileOptions, type ProfileReport } from "@wasys-dev/unkernel/core/internals";
import { bootWithRuntime, type AttachedRuntimeHandle } from "./runtime-adapter.ts";
import {
	attachOn,
	attachUsbBackends,
	awakeTimeout,
	BluetoothHost,
	CameraHost,
	connectOn,
	execOn,
	MountError,
	prepareVk,
	PtyError,
	SerialHost,
	serialPorts,
	SNAPSHOT_COMMIT_TIMEOUT_MS,
	SnapshotCommitError,
	snapshotCpuMismatch,
	spawnOn,
	startVk,
	UsbHost,
	usbPorts,
	VaHost,
	type AttachOptions,
	type CameraFormat,
	type GlHost,
	type Pty as TtyPty,
	type ShmSnapshot,
	type SnapshotOptions,
	type TtySessionSnapshot,
	type VaOptions,
	type VkHost as UnkernelVkHost,
	type Vsock,
	type SerialUp,
} from "@wasys-dev/unkernel/core/internals";
import type { TailscaleClient } from "@wasys-dev/unkernel/tailscale";
import { ShmError, ShmHost } from "./shm.ts";
import { ShmProtoUnsupportedError, shmProtoRead, shmProtoStat, shmProtoWrite } from "./shm-proto.ts";
import { TTY_PORT, VsockHost } from "./vsock.ts";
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
	MountHandle,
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

interface WasysMountSnapshotEntry {
	path: string;
	readOnly: boolean;
	files?: string[];
}

function makeEstaleError(path: string): Error & { code: string; errno: number } {
	const err = new Error(`ESTALE: stale file handle: ${path}`) as Error & { code: string; errno: number };
	err.code = "ESTALE";
	err.errno = 116;
	return err;
}

function normalizeMountPath(p: string): string {
	const out: string[] = [];
	for (const part of p.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") {
			out.pop();
		} else {
			out.push(part);
		}
	}
	return "/" + out.join("/");
}

async function captureMountSnapshots(mounts: ReadonlyMap<string, { fs: HostFs | PosixFs; readOnly: boolean }>): Promise<WasysMountSnapshotEntry[]> {
	const out: WasysMountSnapshotEntry[] = [];
	for (const [mountPath, entry] of mounts) {
		const rec: WasysMountSnapshotEntry = { path: mountPath, readOnly: entry.readOnly };
		const hostFs = entry.fs as HostFs;
		if (typeof hostFs.readdir === "function" && typeof hostFs.stat === "function") {
			const files: string[] = [];
			const walk = async (dir: string) => {
				if (files.length >= 256) return;
				let names: string[];
				try {
					names = await hostFs.readdir(dir);
				} catch {
					return;
				}
				for (const name of names) {
					if (files.length >= 256) return;
					const full = dir === "/" ? `/${name}` : `${dir}/${name}`;
					try {
						const st = await hostFs.stat(full);
						if (st.type === "dir") await walk(full);
						else files.push(full);
					} catch {
						// ignore unreadable entries
					}
				}
			};
			await walk("/");
			if (files.length > 0) rec.files = files;
		}
		out.push(rec);
	}
	return out;
}

function wrapRestoredMountFs(fs: HostFs | PosixFs, savedFiles: string[] | undefined): HostFs | PosixFs {
	if (!savedFiles || savedFiles.length === 0) return fs;
	const hostFs = fs as HostFs;
	if (typeof hostFs.readFile !== "function" || typeof hostFs.stat !== "function") return fs;
	const known = new Set(savedFiles);
	const norm = (p: string) => (p.startsWith("/") ? p : `/${p}`);
	const isEnoent = (err: unknown) => (err as { code?: unknown; errno?: unknown })?.code === "ENOENT" || (err as { errno?: unknown })?.errno === 2;
	return {
		...hostFs,
		async readFile(p: string): Promise<Uint8Array> {
			const np = norm(p);
			try {
				return await hostFs.readFile(p);
			} catch (err) {
				if (known.has(np) && isEnoent(err)) throw makeEstaleError(np);
				throw err;
			}
		},
		async stat(p: string) {
			const np = norm(p);
			try {
				return await hostFs.stat(p);
			} catch (err) {
				if (known.has(np) && isEnoent(err)) throw makeEstaleError(np);
				throw err;
			}
		},
		async writeFile(p: string, data: Uint8Array): Promise<void> {
			const np = norm(p);
			await hostFs.writeFile(p, data);
			known.delete(np);
		},
		async unlink(p: string): Promise<void> {
			const np = norm(p);
			await hostFs.unlink(p);
			known.delete(np);
		},
		...(hostFs.rename
			? {
					async rename(oldPath: string, newPath: string): Promise<void> {
						await hostFs.rename!(oldPath, newPath);
						known.delete(norm(oldPath));
						known.delete(norm(newPath));
					},
				}
			: {}),
		...(hostFs.readdir ? { readdir: (p: string) => hostFs.readdir(p) } : {}),
		...(hostFs.mkdir ? { mkdir: (p: string, opts?: { recursive?: boolean }) => hostFs.mkdir(p, opts) } : {}),
		...(hostFs.symlink ? { symlink: (t: string, l: string) => hostFs.symlink!(t, l) } : {}),
		...(hostFs.readlink ? { readlink: (p: string) => hostFs.readlink!(p) } : {}),
	};
}

function normalizeMountFs(entry: HostFs | PosixFs | FsTree): HostFs | PosixFs {
	const rec = entry as unknown as Record<string, unknown>;
	if (typeof rec.getattr === "function" && typeof rec.open === "function") {
		return entry as PosixFs;
	}
	if (typeof rec.readFile === "function" && typeof rec.stat === "function") {
		return entry as HostFs;
	}
	return new MemoryFs(entry as FsTree) as unknown as PosixFs;
}

function encodeUleb128(value: number): number[] {
	const out: number[] = [];
	let n = value >>> 0;
	do {
		let b = n & 0x7f;
		n >>>= 7;
		if (n !== 0) b |= 0x80;
		out.push(b);
	} while (n !== 0);
	return out;
}

function encodeWasmSection(id: number, bytes: number[]): number[] {
	return [id, ...encodeUleb128(bytes.length), ...bytes];
}

function encodeWasmName(name: string): number[] {
	const out = [name.length];
	for (let i = 0; i < name.length; i++) out.push(name.charCodeAt(i));
	return out;
}

/**
 * Tiny (~115 B) inline Wasm SIMD module exporting `last_nz(end)` which
 * backward-scans `[0, end)` in 64-byte `4 x v128.load` + `v128.or` +
 * `v128.any_true` strides and returns the byte offset right after the highest
 * non-zero 64-byte line (or 0 if all zero). Crosses JS->Wasm exactly once.
 */
function buildLastNz64ModuleBytes(is64: boolean, isShared: boolean): Uint8Array<ArrayBuffer> {
	const addrType = is64 ? 0x7e : 0x7f;
	const eqz = is64 ? 0x50 : 0x45;
	const sub = is64 ? 0x7d : 0x6b;
	const add = is64 ? 0x7c : 0x6a;
	const const64 = is64 ? [0x42, 0xc0, 0x00] : [0x41, 0xc0, 0x00];
	const memFlags = (isShared ? 0x03 : 0x00) | (is64 ? 0x04 : 0x00);
	const memLimits = isShared ? [0x00, ...encodeUleb128(is64 ? 262144 : 65536)] : [0x00];
	const body = [
		0x00, // 0 extra locals (param 0 is off)
		0x02, 0x40, // block
		0x03, 0x40, // loop
		0x20, 0x00, eqz, 0x0d, 0x01, // if off == 0: break
		0x20, 0x00, ...const64, sub, 0x22, 0x00, // off -= 64 (tee)
		0xfd, 0x00, 0x04, 0x00, // v128.load offset=0
		0x20, 0x00, 0xfd, 0x00, 0x04, 0x10, // v128.load offset=16
		0xfd, 0x50, // v128.or
		0x20, 0x00, 0xfd, 0x00, 0x04, 0x20, // v128.load offset=32
		0x20, 0x00, 0xfd, 0x00, 0x04, 0x30, // v128.load offset=48
		0xfd, 0x50, // v128.or
		0xfd, 0x50, // v128.or
		0xfd, 0x53, // v128.any_true
		0x04, 0x40, // if
		0x20, 0x00, ...const64, add, 0x0f, // return off + 64
		0x0b, // end if
		0x0c, 0x00, // br loop
		0x0b, // end loop
		0x0b, // end block
		is64 ? 0x42 : 0x41, 0x00, // return 0
		0x0b,
	];
	return new Uint8Array([
		0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
		...encodeWasmSection(1, [0x01, 0x60, 0x01, addrType, 0x01, addrType]),
		...encodeWasmSection(2, [
			0x01,
			...encodeWasmName("env"),
			...encodeWasmName("memory"),
			0x02,
			memFlags,
			...memLimits,
		]),
		...encodeWasmSection(3, [0x01, 0x00]),
		...encodeWasmSection(7, [0x01, ...encodeWasmName("last_nz"), 0x00, 0x00]),
		...encodeWasmSection(10, [0x01, ...encodeUleb128(body.length), ...body]),
	]);
}

const lastNzModuleCache = new Map<string, WebAssembly.Module | null>();

function getLastNzModule(is64: boolean, isShared: boolean): WebAssembly.Module | null {
	const key = `${is64 ? 64 : 32}:${isShared ? "s" : "u"}`;
	const cached = lastNzModuleCache.get(key);
	if (cached !== undefined) return cached;
	if (typeof WebAssembly?.Module !== "function") {
		lastNzModuleCache.set(key, null);
		return null;
	}
	try {
		const mod = new WebAssembly.Module(buildLastNz64ModuleBytes(is64, isShared));
		lastNzModuleCache.set(key, mod);
		return mod;
	} catch {
		lastNzModuleCache.set(key, null);
		return null;
	}
}

function findLiveMemoryEndSimd(
	view: Uint8Array,
	pageBytes: number,
	wasmMemory: WebAssembly.Memory,
	is64: boolean,
): number | null {
	const byteLength = view.byteLength;
	if (view.buffer !== wasmMemory.buffer || view.byteOffset !== 0) return null;
	if (!is64 && byteLength > 0xffffffff) return null;
	const isShared = typeof SharedArrayBuffer === "function" && wasmMemory.buffer instanceof SharedArrayBuffer;
	const mod = getLastNzModule(is64, isShared);
	if (!mod) return null;
	try {
		const inst = new WebAssembly.Instance(mod, { env: { memory: wasmMemory } });
		const lastNz = inst.exports.last_nz;
		if (typeof lastNz !== "function") return null;
		// Check unaligned trailing bytes (< 64) before invoking the 64-byte SIMD scan.
		const alignedLen = byteLength & ~63;
		for (let i = byteLength - 1; i >= alignedLen; i--) {
			if (view[i] !== 0) return byteLength;
		}
		if (alignedLen === 0) return 0;
		const hit = is64 ? Number(lastNz(BigInt(alignedLen))) : (lastNz(alignedLen >>> 0) as number) >>> 0;
		if (hit === 0) return 0;
		return Math.min(byteLength, Math.ceil(hit / pageBytes) * pageBytes);
	} catch {
		return null;
	}
}

/**
 * Backward-scans `view` in `pageBytes` pages to find the byte offset right
 * after the last non-zero page (used to trim trailing zero pages before
 * enforcing snapshot size caps). Uses inline Wasm SIMD (`v128.load` +
 * `v128.any_true`) when backed by a matching `WebAssembly.Memory`, falling
 * back to 8x-unrolled `Uint32Array` (avoiding V8 BigInt boxing / GC cliffs
 * seen with `BigUint64Array`) or a byte scan for unaligned views.
 */
export function findLiveMemoryEnd(
	view: Uint8Array,
	pageBytes = 65536,
	wasmMemory?: WebAssembly.Memory,
	address?: "i32" | "i64",
): number {
	const byteLength = view.byteLength;
	if (byteLength === 0) return 0;
	if (wasmMemory) {
		const tryOrder: boolean[] = address === "i64" ? [true] : address === "i32" ? [false] : [false, true];
		for (const is64 of tryOrder) {
			const simdRes = findLiveMemoryEndSimd(view, pageBytes, wasmMemory, is64);
			if (simdRes !== null) return simdRes;
		}
	}
	const u32Aligned = (view.byteOffset & 3) === 0 && (pageBytes & 3) === 0;
	const u32 = u32Aligned ? new Uint32Array(view.buffer, view.byteOffset, byteLength >>> 2) : undefined;
	const totalPages = Math.ceil(byteLength / pageBytes);
	for (let p = totalPages - 1; p >= 0; p--) {
		const start = p * pageBytes;
		const end = Math.min(start + pageBytes, byteLength);
		const len = end - start;
		let nonZero = false;
		if (u32 && (len & 3) === 0) {
			const wStart = start >>> 2;
			let w = (end >>> 2) - 1;
			for (; w - 7 >= wStart; w -= 8) {
				if (
					(u32[w] |
						u32[w - 1] |
						u32[w - 2] |
						u32[w - 3] |
						u32[w - 4] |
						u32[w - 5] |
						u32[w - 6] |
						u32[w - 7]) !==
					0
				) {
					nonZero = true;
					break;
				}
			}
			if (!nonZero) {
				for (; w >= wStart; w--) {
					if (u32[w] !== 0) {
						nonZero = true;
						break;
					}
				}
			}
		} else {
			for (let i = end - 1; i >= start; i--) {
				if (view[i] !== 0) {
					nonZero = true;
					break;
				}
			}
		}
		if (nonZero) {
			return Math.min(byteLength, (p + 1) * pageBytes);
		}
	}
	return 0;
}

function adaptVsockForUnkernel(hostVsock: VsockHost): Vsock {
	return {
		guestCid: 3,
		listen: (port: number, onConnection?: (conn: unknown) => void) =>
			hostVsock.listen(port, onConnection as never),
		connect: (port: number) => hostVsock.connect(port),
		onKnock: (port: number, cb: () => void) => hostVsock.onKnock(port, cb),
		get stats() {
			return hostVsock.stats();
		},
	} as unknown as Vsock;
}

function adaptProfilerExports(exports?: WebAssembly.Exports): WebAssembly.Exports | undefined {
	if (!exports) return undefined;
	if (exports.kw_prof instanceof WebAssembly.Global) return exports;
	const data = exports.kw_prof_data;
	if (data instanceof WebAssembly.Global) {
		return { ...exports, kw_prof: data };
	}
	const addrFn = exports.kw_prof_addr;
	if (typeof addrFn === "function") {
		const raw = (addrFn as () => unknown)();
		const addr = typeof raw === "bigint" ? Number(raw) : typeof raw === "number" ? raw : NaN;
		if (Number.isInteger(addr) && addr >= 0 && addr <= 0xffffffff) {
			return {
				...exports,
				kw_prof: new WebAssembly.Global({ value: "i32", mutable: false }, addr),
			};
		}
	}
	return exports;
}

export class KernelInstance implements KernelHandle {
	readonly cmdline: string;
	readonly distro: DistroInfo | undefined;
	readonly exited: Promise<ExitResult>;
	readonly output: ReadableStream<Uint8Array>;
	readonly input: WritableStream<Uint8Array | string>;
	readonly memoryMiB: number;
	readonly memory64: boolean;
	readonly transport: KernelTransport = "inline";
	readonly display: { readonly mode: DisplayMode | null } | undefined;
	readonly evdev: InputHost | undefined;
	readonly sound: { readonly state: { rate: number; channels: number; format: "s16le" | "u8" }; readonly playing: boolean } | undefined;
	readonly soundIn: { readonly state: { rate: number; channels: number; format: "s16le" | "u8" }; readonly capturing: boolean } | undefined;
	readonly camera: CameraHost | undefined;
	readonly gpu: { stats(): GpuStats } | undefined;
	readonly vk: { stats(): VkStats } | undefined;
	readonly vsock: VsockHost | undefined;
	readonly shm: ShmHost | undefined;
	readonly serial: SerialHost | undefined;
	readonly bluetooth: BluetoothHost | undefined;
	readonly usb: UsbHost | undefined;
	readonly gl: GlHost | undefined = undefined;
	readonly va: VaHost | undefined;
	readonly vkServer: UnkernelVkHost | undefined;
	readonly codeArena: CodeArenaBridge;
	readonly jit: KernelJitHandle;

	private readonly platform: Platform;
	private readonly opts: CreateKernelOptions;
	private readonly mountMgr = new MountManager();
	private readonly mountBackends = new Set<HostFs | PosixFs>();
	private readonly closedMountBackends = new Set<HostFs | PosixFs>();
	private readonly outputListeners = new Set<(bytes: Uint8Array) => void>();
	private readonly displayHost?: DisplayHost;
	private readonly soundHost?: SoundHost;
	private readonly soundInHost?: SoundInHost;
	private readonly commandTable: CommandTable;
	private readonly initialCommands: Array<[string, HostCommand]>;
	private profiler?: Profiler;
	private wasiServer?: { readonly port?: number; readonly shared?: boolean; readonly stats?: object; close(): void };
	private shmBinarySupported = true;
	private runtimeHandle?: AttachedRuntimeHandle;
	/** Set by the runtime adapter at boot: routes the SerialHost's up batches into the virtio-console serial bridge. */
	serialUpSink?: (ops: SerialUp[]) => void;
	private streamController?: ReadableStreamDefaultController<Uint8Array>;
	private resolveExited!: (res: ExitResult) => void;
	private readonly startTime = performance.now();
	private compileMs: number;
	private stopped = false;
	private baseReadyNotified = false;
	private baseReadyTail = "";
	private pendingStopResult?: { code?: number; reason?: string };
	private syscalls = 0;
	private jitBlocksCompiled = 0;
	private stdoutBytes = 0;
	private stderrBytes = 0;
	private readonly blockStats = { reads: 0, writes: 0, bytesRead: 0, bytesWritten: 0 };
	private readonly netStats = { rxPackets: 0, txPackets: 0, rxBytes: 0, txBytes: 0 };
	private readonly detachablePtys = new Set<TtySessionSnapshot>();
	private nextDynMountId = 0;
	private readonly dynamicMountSlots = new Map<string, string>();

	get mounts() {
		return this.mountMgr.mounts;
	}

	get commands(): ReadonlyMap<string, HostCommand> {
		return this.commandTable.commands;
	}

	get tailscale(): TailscaleClient | undefined {
		return this.runtimeHandle?.tailscale;
	}

	get wasi(): { readonly port?: number; readonly shared?: boolean; readonly stats?: object; close(): void } | undefined {
		return this.wasiServer;
	}

	constructor(platform: Platform, opts: CreateKernelOptions, compileMs: number) {
		this.platform = platform;
		this.opts = opts;
		this.compileMs = compileMs;
		this.memoryMiB = opts.memoryMiB ?? platform.defaultMemoryMiB?.() ?? 256;
		this.memory64 = opts.memory64 ?? true;
		if (opts.memoryMiB !== undefined && (!Number.isFinite(opts.memoryMiB) || opts.memoryMiB < 8)) {
			throw new BootError("boot", `memoryMiB must be a finite number >= 8 (got ${opts.memoryMiB})`);
		}
		if (opts.cpus !== undefined && (!Number.isInteger(opts.cpus) || opts.cpus < 1 || opts.cpus > 64)) {
			throw new BootError("boot", `cpus must be an integer between 1 and 64 (got ${opts.cpus})`);
		}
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

		if ((opts.display || opts.gpu) && opts.display !== false) {
			this.displayHost = new DisplayHost(typeof opts.display === "boolean" || !opts.display ? true : opts.display, opts.onDisplay);
			this.display = this.displayHost;
			this.evdev = new InputHost();
		}
		if (opts.sound || opts.soundIn) {
			this.soundHost = new SoundHost(opts.sound ?? true);
			this.sound = this.soundHost;
		}
		if (opts.soundIn) {
			this.soundInHost = new SoundInHost(opts.soundIn);
			this.soundIn = this.soundInHost;
		}
		const logFn = opts.log ?? ((msg: string) => console.error(msg));
		if (opts.camera) {
			this.camera = new CameraHost({
				enabled: opts.camera,
				memory: () => this.runtimeHandle?.machine.memory ?? new WebAssembly.Memory({ initial: 1 }),
				log: logFn,
			});
		}
		if (opts.gpu) {
			this.gpu = new GpuHost(opts.gpu);
		}
		if (opts.vk) {
			this.vk = new VkHost(opts.vk);
		}
		if (opts.vsock !== false) {
			this.vsock = new VsockHost();
		}
		if (opts.shm) {
			this.shm = new ShmHost({
				isLive: () => !this.stopped && Boolean(this.runtimeHandle?.hasVsock && this.vsock),
				readFile: async (name: string) => {
					if (this.shmBinarySupported && this.vsock) {
						try {
							return await shmProtoRead(this.vsock, name, { retryConnect: Boolean(this.runtimeHandle?.hasVsock) });
						} catch (err) {
							if (!(err instanceof ShmProtoUnsupportedError)) throw err;
							this.shmBinarySupported = false;
						}
					}
					const guestPath = `/dev/shm/${name}`;
					const readRes = await this.exec("/bin/cat", [guestPath], { encoding: "buffer" });
					if (readRes.code !== 0) {
						const errText = readRes.stderr instanceof Uint8Array ? new TextDecoder().decode(readRes.stderr) : String(readRes.stderr ?? "");
						if (/No such file/i.test(errText)) throw new ShmError("ENOENT", `shm: ${guestPath}: ENOENT`);
						if (/Is a directory/i.test(errText)) throw new ShmError("EISDIR", `shm: ${guestPath}: EISDIR`);
						throw new ShmError("EIO", `shm: read ${guestPath} failed (code=${readRes.code})`);
					}
					return readRes.stdout instanceof Uint8Array ? readRes.stdout : new Uint8Array(0);
				},
				writeFile: async (name: string, data: Uint8Array, mode?: number, exclusive?: boolean) => {
					if (this.shmBinarySupported && this.vsock) {
						try {
							await shmProtoWrite(this.vsock, name, data, mode, exclusive, { retryConnect: Boolean(this.runtimeHandle?.hasVsock) });
							return;
						} catch (err) {
							if (!(err instanceof ShmProtoUnsupportedError)) throw err;
							this.shmBinarySupported = false;
						}
					}
					const guestPath = `/dev/shm/${name}`;
					if (exclusive) {
						const probe = await this.exec("/bin/cat", [guestPath], { encoding: "buffer" });
						if (probe.code === 0) {
							throw new ShmError("EEXIST", `shm: ${guestPath}: EEXIST`);
						}
					}
					const modeStr = mode !== undefined ? mode.toString(8) : "";
					const script = modeStr
						? "cat > \"$1\" && chmod \"$2\" \"$1\""
						: "cat > \"$1\"";
					const args = modeStr ? ["-c", script, "sh", guestPath, modeStr] : ["-c", script, "sh", guestPath];
					try {
						const wr = await this.exec("/bin/sh", args, { input: data });
						if (wr.code !== 0) {
							throw new ShmError("EIO", `shm: write ${guestPath} failed (code=${wr.code})`);
						}
					} catch (err) {
						if ((err as { guestCode?: string })?.guestCode === "ENOENT") {
							return;
						}
						throw err;
					}
				},
				statFile: async (name: string) => {
					if (this.shmBinarySupported && this.vsock) {
						try {
							return await shmProtoStat(this.vsock, name, { retryConnect: Boolean(this.runtimeHandle?.hasVsock) });
						} catch (err) {
							if (!(err instanceof ShmProtoUnsupportedError)) throw err;
							this.shmBinarySupported = false;
						}
					}
					const guestPath = `/dev/shm/${name}`;
					const res = await this.exec("/bin/cat", [guestPath], { encoding: "buffer" });
					if (res.code !== 0) {
						const errText = res.stderr instanceof Uint8Array ? new TextDecoder().decode(res.stderr) : String(res.stderr ?? "");
						if (/Is a directory/i.test(errText)) return { size: 0, isDir: true };
						return null;
					}
					const bytes = res.stdout instanceof Uint8Array ? res.stdout.byteLength : 0;
					return { size: bytes, isDir: false };
				},
			});
			const savedShm = opts.restore?.devices?.shm as ShmSnapshot | null | undefined;
			if (savedShm) {
				this.shm.restore(savedShm);
			}
		}
		if (opts.serial) {
			const ports = serialPorts(opts.serial);
			if (ports > 0) {
				this.serial = new SerialHost({ ports, send: (ops) => this.serialUpSink?.(ops), log: logFn });
				if (typeof opts.serial === "object" && opts.serial.attach) {
					opts.serial.attach.forEach((b, i) => {
						if (!b) return;
						try {
							this.serial!.attach(b, i);
						} catch (e) {
							logFn(`[serial] ${(e as Error).message}`);
						}
					});
				}
			}
		}
		if (opts.bluetooth) {
			this.bluetooth = new BluetoothHost({
				send: (msg) => {
					this.runtimeHandle?.sendBluetooth?.(msg);
				},
				log: logFn,
			});
			if (typeof opts.bluetooth === "object" && opts.bluetooth.attach) {
				void this.bluetooth.attach(opts.bluetooth.attach).catch((e) => logFn(`[bluetooth] ${(e as Error)?.message ?? e}`));
			}
		}
		if (opts.usb) {
			const ports = usbPorts(opts.usb);
			if (ports > 0) {
				this.usb = new UsbHost({ ports, log: logFn });
				if (typeof opts.usb === "object" && opts.usb.attach) {
					attachUsbBackends(this.usb, opts.usb.attach, logFn);
				}
			}
		}
		const unkernelVsock = this.vsock ? adaptVsockForUnkernel(this.vsock) : undefined;
		if (opts.va && unkernelVsock) {
			const vaOpts: VaOptions = typeof opts.va === "object" ? opts.va : {};
			this.va = new VaHost(unkernelVsock, vaOpts, logFn);
		}
		if (opts.vk && unkernelVsock && platform.vk) {
			const prep = prepareVk(opts.vk as never, Boolean(this.vsock), platform.vk(), logFn);
			if (prep) {
				this.vkServer = startVk(prep, unkernelVsock, logFn);
			}
		}
		this.initialCommands = parseCommands(opts.commands, Boolean(this.vsock));
		this.commandTable = new CommandTable(unkernelVsock, (msg) => {
			if (opts.log) opts.log(msg);
			else this.emitOutput(new TextEncoder().encode(`${msg}\n`));
		});
		if (opts.mounts) {
			if (Array.isArray(opts.mounts)) {
				for (const m of opts.mounts) {
					const norm = normalizeMountFs(m.fs);
					this.mountBackends.add(norm);
					this.mountMgr.mount(m.path, norm, { readOnly: m.readOnly });
				}
			} else {
				for (const [p, entry] of Object.entries(opts.mounts)) {
					if (entry && typeof entry === "object" && "fs" in entry && (entry as { fs?: unknown }).fs) {
						const m = entry as { fs: HostFs | PosixFs | FsTree; readOnly?: boolean };
						const norm = normalizeMountFs(m.fs);
						this.mountBackends.add(norm);
						this.mountMgr.mount(p, norm, { readOnly: m.readOnly });
					} else {
						const norm = normalizeMountFs(entry as HostFs | PosixFs | FsTree);
						this.mountBackends.add(norm);
						this.mountMgr.mount(p, norm);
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
		if (!this.baseReadyNotified && this.vsock && bytes.byteLength > 0) {
			let chunk = "";
			for (let i = 0; i < bytes.byteLength; i++) {
				chunk += String.fromCharCode(bytes[i]!);
			}
			const combined = this.baseReadyTail + chunk;
			if (combined.includes("WASYS_BASE_READY")) {
				this.baseReadyNotified = true;
				this.baseReadyTail = "";
				this.vsock.notifyKnock(TTY_PORT);
			} else {
				this.baseReadyTail = combined.length > 32 ? combined.slice(-32) : combined;
			}
		}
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
		if (this.stopped) return () => {};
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
		if (this.opts.profile && !this.profiler) {
			const profOpts = this.opts.profile === true ? {} : this.opts.profile;
			const p = new Profiler(profOpts);
			const mem = handle.machine.memory;
			const shared =
				handle.machine.sharedMemory ??
				(typeof SharedArrayBuffer !== "undefined" && mem.buffer instanceof SharedArrayBuffer);
			const logFn = this.opts.log ?? ((msg: string) => console.error(msg));
			if (
				p.attach(
					{
						memory: mem,
						sharedMemory: shared,
						exports: adaptProfilerExports(handle.machine.exports),
						irqAddr: handle.machine.irqAddr,
						cpus: this.opts.cpus ?? 1,
						log: logFn,
					},
					this.platform.spawnSampler,
				)
			) {
				this.profiler = p;
			}
		}
		if (this.opts.wasi && this.vsock && !this.wasiServer && this.platform.serveWasi) {
			this.wasiServer = this.platform.serveWasi(adaptVsockForUnkernel(this.vsock), { log: this.opts.log });
		}
	}

	private closeMountBackendsOnce(): void {
		for (const fs of this.mountBackends) {
			if (this.closedMountBackends.has(fs)) continue;
			this.closedMountBackends.add(fs);
			const closeFn = (fs as { close?: () => unknown }).close;
			if (typeof closeFn === "function") {
				try {
					void Promise.resolve(closeFn.call(fs)).catch(() => {});
				} catch {
					// ignore
				}
			}
		}
	}

	finishWithExit(res: ExitResult): void {
		if (!this.stopped) {
			this.stopped = true;
			this.shm?.shutdown();
			this.vsock?.markClosed();
			this.va?.shutdown();
			this.vkServer?.shutdown();
			this.serial?.shutdown();
			this.bluetooth?.shutdown();
			this.usb?.shutdown();
			this.commandTable.shutdown();
			this.wasiServer?.close();
			this.wasiServer = undefined;
			this.profiler?.stop();
			this.closeMountBackendsOnce();
			try {
				this.streamController?.close();
			} catch {
				// ignore
			}
			// Listeners can never see output again once the stream is closed: drop them
			// so an exited kernel does not pin its callbacks.
			this.outputListeners.clear();
			this.resolveExited(
				this.pendingStopResult
					? {
							kind: res.kind,
							code: this.pendingStopResult.code ?? res.code,
							...(this.pendingStopResult.reason !== undefined
								? { reason: this.pendingStopResult.reason }
								: res.reason !== undefined
									? { reason: res.reason }
									: {}),
						}
					: res,
			);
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

	async sync(opts?: { timeout?: number }): Promise<boolean> {
		if (this.stopped) return true;
		if (this.vsock && this.runtimeHandle) {
			const execOpts = opts?.timeout != null ? { signal: AbortSignal.timeout(opts.timeout) } : undefined;
			try {
				return await this.commandTable.gate(async () => {
					const res = await this.exec("kwbox", ["sync"], execOpts);
					if (res.code === 0) return true;
					if (res.code === 127) {
						const fallback = await this.exec("/bin/sync", [], execOpts);
						return fallback.code === 0;
					}
					return false;
				});
			} catch {
				return this.stopped;
			}
		}
		return true;
	}

	async addCommand(name: string, fn: HostCommand, opts?: { timeout?: number }): Promise<void> {
		if (!this.runtimeHandle && this.vsock && !this.stopped) {
			// Validate before reporting the missing guest, just as CommandTable.add does.
			parseCommands({ [name]: fn }, true);
			throw new CommandError("ENODEV", "addCommand() requires a running kernel");
		}
		return this.commandTable.add(name, fn, opts);
	}

	async removeCommand(name: string, opts?: { timeout?: number }): Promise<void> {
		return this.commandTable.remove(name, opts);
	}

	async profile(_opts: ProfileOptions = {}): Promise<ProfileReport | undefined> {
		if (!this.profiler) {
			return undefined;
		}
		return this.profiler.report();
	}

	async snapshot(opts?: SnapshotOptions): Promise<KernelSnapshot> {
		if (this.stopped) {
			throw new PtyError("ECONNABORTED", "snapshot() on a stopped kernel");
		}
		const memBuf = this.runtimeHandle?.machine.memory.buffer;
		const maxCopyBytes = Math.max(512, Math.ceil(this.memoryMiB)) * 1024 * 1024;
		let memory: Uint8Array;
		if (!memBuf) {
			memory = new Uint8Array(0);
		} else if (memBuf.byteLength <= maxCopyBytes) {
			memory = new Uint8Array(memBuf).slice();
		} else {
			// Trim trailing zero 64 KiB pages before enforcing the snapshot limit.
			const view = new Uint8Array(memBuf);
			const liveEnd = findLiveMemoryEnd(
				view,
				65536,
				this.runtimeHandle?.machine.memory,
				this.memory64 ? "i64" : "i32",
			);
			if (liveEnd > maxCopyBytes) {
				throw new BootError(
					"boot",
					`snapshot: live memory (${Math.ceil(liveEnd / (1024 * 1024))} MiB) exceeds ${maxCopyBytes / (1024 * 1024)} MiB limit`,
				);
			}
			memory = view.subarray(0, liveEnd).slice();
		}
		const savedMounts = await captureMountSnapshots(this.mountMgr.mounts);
		const devices: Record<string, unknown> = {
			...(this.vsock ? { vsock: null } : {}),
			...(this.shm ? { shm: this.shm.snapshot() } : {}),
			...(this.display ? { display: null } : {}),
			...(this.sound ? { sound: null } : {}),
			...(this.soundIn ? { soundIn: null } : {}),
			...(this.camera ? { camera: null } : {}),
			...(this.gpu ? { gpu: null } : {}),
			...(this.opts.net ? { network: null } : {}),
			...(savedMounts.length > 0 ? { wasysMounts: savedMounts } : {}),
		};
		const snap: KernelSnapshot = {
			version: 1,
			fingerprint: "wasys-v1",
			cpus: this.opts.cpus ?? 1,
			memory64: this.memory64,
			memory,
			monotonicMs: Math.max(0, Math.round(performance.now() - this.startTime)),
			consoleSize: 0,
			input: new Uint8Array(0),
			disks: [],
			devices: devices as KernelSnapshot["devices"],
			...(this.detachablePtys.size > 0 ? { ttys: [...this.detachablePtys] } : {}),
		};
		if (opts?.commit) {
			const timeoutMs = opts.commitTimeoutMs ?? SNAPSHOT_COMMIT_TIMEOUT_MS;
			const controller = new AbortController();
			let timedOut = false;
			const cancelTimer = awakeTimeout(() => {
				timedOut = true;
				controller.abort(new SnapshotCommitError(`snapshot: commit timed out after ${timeoutMs}ms`, { timedOut: true }));
			}, timeoutMs);
			let rejectAbort: (err: unknown) => void = () => {};
			const abortPromise = new Promise<never>((_resolve, reject) => {
				rejectAbort = reject;
			});
			const onAbort = () => {
				rejectAbort(
					controller.signal.reason ??
						new SnapshotCommitError("snapshot: commit aborted", { timedOut }),
				);
			};
			controller.signal.addEventListener("abort", onAbort, { once: true });
			try {
				await Promise.race([
					Promise.resolve().then(() => opts.commit!(snap, controller.signal)),
					abortPromise,
				]);
			} catch (err) {
				if (err instanceof SnapshotCommitError) throw err;
				throw new SnapshotCommitError(
					`snapshot: not committed (${(err as Error)?.message ?? String(err)}); the kernel runs on`,
					{ timedOut, cause: err },
				);
			} finally {
				cancelTimer();
				controller.signal.removeEventListener("abort", onAbort);
			}
			if (opts.hold) {
				const holdController = new AbortController();
				const decision = await opts.hold(snap, holdController.signal);
				if (decision === "stop") {
					await this.stop({ code: 0, reason: "stopped after a snapshot" });
				}
				return snap;
			}
		}
		if (opts?.stop) {
			await this.stop({ code: 0, reason: "stopped after a snapshot" });
		}
		return snap;
	}

	async attach(session: string | TtySessionSnapshot, opts?: AttachOptions): Promise<TtyPty> {
		if (this.stopped) {
			throw new PtyError("ECONNABORTED", "attach() on a stopped kernel");
		}
		if (!this.runtimeHandle && this.vsock) {
			throw new BootError("boot", "attach() requires a running kernel");
		}
		return attachOn(this.vsock as unknown as Vsock | undefined, session, opts);
	}

	async stop(res?: { code?: number; reason?: string }): Promise<ExitResult> {
		if (res) this.pendingStopResult = res;
		this.shm?.shutdown();
		this.vsock?.markClosed();
		this.commandTable.shutdown();
		this.wasiServer?.close();
		this.wasiServer = undefined;
		this.vkServer?.shutdown();
		this.profiler?.stop();
		this.closeMountBackendsOnce();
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
			this.outputListeners.clear();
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
			...(this.vsock ? { vsock: this.vsock.stats() } : {}),
			...(this.shm ? { shm: this.shm.stats } : {}),
			...(this.displayHost ? { display: { ...this.displayHost.stats } } : {}),
			...(this.evdev ? { evdev: { ...this.evdev.stats } } : {}),
			...(this.soundHost ? { sound: { ...this.soundHost.stats } } : {}),
			...(this.soundInHost ? { soundIn: { ...this.soundInHost.captureStats } } : {}),
			...(this.camera ? { camera: this.camera.stats } : {}),
			...(this.gpu ? { gpu: this.gpu.stats() } : {}),
			...(this.vk ? { vk: this.vk.stats() } : {}),
			...(this.serial ? { serial: this.serial.stats } : {}),
			...(this.bluetooth ? { bluetooth: this.bluetooth.stats } : {}),
			...(this.usb ? { usb: this.usb.stats } : {}),
		};
	}

	async exec(file: string, args?: readonly string[], opts?: ExecOptions & { encoding?: "utf8" }): Promise<ExecResult<string>>;
	async exec(file: string, args: readonly string[] | undefined, opts: ExecOptions & { encoding: "buffer" }): Promise<ExecResult<Uint8Array>>;
	async exec(file: string, args: readonly string[] = [], opts: ExecOptions = {}): Promise<ExecResult<string> | ExecResult<Uint8Array>> {
		if ((opts as { detachable?: unknown }).detachable !== undefined && (opts as { detachable?: unknown }).detachable !== false) {
			throw new RangeError("only a session on a pty can be detachable");
		}
		if (this.stopped) {
			throw new PtyError("ECONNABORTED", "exec() on a stopped kernel");
		}
		if (opts.signal?.aborted) {
			throw new PtyError("ABORTED", "exec() aborted");
		}
		if (!this.runtimeHandle) {
			throw new BootError("boot", "exec() requires a running kernel. Install @wasys-dev/kernel and @wasys-dev/base-assets or pass runtime and initcpio.");
		}
		if (!this.vsock) {
			throw new BootError("boot", `exec(${file}) requires a booted vmlinux.wasm kernel instance with vsock`);
		}
		const mergedOpts =
			this.opts.user !== undefined && opts.user === undefined
				? { ...opts, user: this.opts.user }
				: opts;
		const res = await this.commandTable.gate(() =>
			execOn(this.vsock as unknown as Vsock, file, args, mergedOpts as never),
		);
		const code = res.exitCode ?? (res.signal ? 128 + res.signal : 0);
		return {
			...res,
			code,
		} as ExecResult<string> | ExecResult<Uint8Array>;
	}

	async spawn(file: string | undefined, args: readonly string[] | undefined, opts: SpawnOptions & { pty: false }): Promise<Subprocess>;
	async spawn(file?: string, args?: readonly string[], opts?: SpawnOptions): Promise<Pty>;
	async spawn(file?: string, args: readonly string[] = [], opts: SpawnOptions = {}): Promise<Pty | Subprocess> {
		if (opts.pty === false && (opts as { detachable?: unknown }).detachable) {
			throw new RangeError("only a session on a pty can be detachable");
		}
		if (this.stopped) {
			throw new PtyError("ECONNABORTED", "spawn() on a stopped kernel");
		}
		if (!this.runtimeHandle) {
			throw new BootError("boot", "spawn() requires a running kernel. Install @wasys-dev/kernel and @wasys-dev/base-assets or pass runtime and initcpio.");
		}
		if (this.vsock) {
			const vsock = this.vsock as unknown as Vsock;
			const mergedSpawnOpts =
				this.opts.user !== undefined && opts.user === undefined
					? { ...opts, user: this.opts.user }
					: opts;
			const handle = await this.commandTable.gate(() =>
				spawnOn(vsock, file, args, mergedSpawnOpts as never),
			);
			const exited = handle.ended.then((e) => (e.type === "exit" ? e.code : e.type === "signal" ? 128 + e.signal : 1));
			if (opts.pty === false) {
				const subHandle = handle as unknown as {
					ended: Promise<{ type: "exit"; code: number } | { type: "signal"; signal: number }>;
					stdout: ReadableStream<Uint8Array>;
					stderr: ReadableStream<Uint8Array>;
					stdin: WritableStream<Uint8Array | string>;
					kill(sig?: string): Promise<void>;
					close(): void;
				};
				const pump = (stream: ReadableStream<Uint8Array>, cb: (d: Uint8Array) => void) => {
					let cancelled = false;
					const reader = stream.getReader();
					void (async () => {
						try {
							while (!cancelled) {
								const { done, value } = await reader.read();
								if (done) break;
								if (value && value.byteLength > 0) cb(value);
							}
						} catch {}
					})();
					return () => {
						cancelled = true;
						void reader.cancel().catch(() => {});
					};
				};
				let stdinTail: Promise<void> = Promise.resolve();
				return {
					...subHandle,
					get exitCode() {
						return (subHandle as { exitCode?: number | null }).exitCode ?? null;
					},
					exited,
					close: () => subHandle.close(),
					write: (d: string | Uint8Array) => {
						stdinTail = stdinTail.then(async () => {
							const w = subHandle.stdin.getWriter();
							try {
								await w.write(d);
							} finally {
								w.releaseLock();
							}
						}).catch(() => {});
					},
					closeStdin: () => {
						stdinTail = stdinTail.then(async () => {
							await subHandle.stdin.close();
						}).catch(() => {});
					},
					kill: (sig?: string | number) => {
						void subHandle.kill(processSignal(sig));
					},
					onStdout: (cb: (d: Uint8Array) => void) => pump(subHandle.stdout, cb),
					onStderr: (cb: (d: Uint8Array) => void) => pump(subHandle.stderr, cb),
				} as unknown as Subprocess;
			}
			const ptyHandle = handle as TtyPty;
			if (ptyHandle.sessionId) {
				const snapEntry: TtySessionSnapshot = {
					id: ptyHandle.sessionId,
					pid: ptyHandle.pid,
					pts: ptyHandle.pts,
					cols: opts.cols ?? 80,
					rows: opts.rows ?? 24,
				};
				this.detachablePtys.add(snapEntry);
				void ptyHandle.ended.then((ev) => {
					if (ev.type === "exit" || ev.type === "signal" || ev.type === "closed") {
						this.detachablePtys.delete(snapEntry);
					}
				}).catch(() => {
					this.detachablePtys.delete(snapEntry);
				});
			}
			return {
				...ptyHandle,
				get cols() {
					return ptyHandle.cols;
				},
				get rows() {
					return ptyHandle.rows;
				},
				get exitCode() {
					return ptyHandle.exitCode;
				},
				exited,
				close: () => ptyHandle.close(),
				write: (d: string | Uint8Array) => {
					return ptyHandle.write(d);
				},
				resize: (cols: number, rows: number) => {
					return ptyHandle.resize(cols, rows);
				},
				kill: (sig?: string | number) => {
					void ptyHandle.kill(processSignal(sig));
				},
				onData: (cb: (d: Uint8Array) => void) => {
					let cancelled = false;
					const reader = ptyHandle.output.getReader();
					void (async () => {
						try {
							while (!cancelled) {
								const { done, value } = await reader.read();
								if (done) break;
								if (value && value.byteLength > 0) cb(value);
							}
						} catch {}
					})();
					return () => {
						cancelled = true;
						void reader.cancel().catch(() => {});
					};
				},
			} as unknown as Pty;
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

	async mount(path: string, fs: HostFs | PosixFs | FsTree, opts?: MountOptions): Promise<MountHandle> {
		if (this.stopped) {
			throw new MountError("ECONNABORTED", "mount() on a stopped kernel");
		}
		if (!this.vsock && this.runtimeHandle) {
			throw new MountError("ENODEV", "mount() requires vsock");
		}
		if (!path || path.trim().length === 0) {
			throw new MountError("EINVAL", "mount() path must not be empty");
		}
		const normPath = normalizeMountPath(path);
		if (this.mountMgr.mounts.has(normPath)) {
			throw new MountError("EBUSY", `${normPath} is already mounted`);
		}
		const normFs = normalizeMountFs(fs);
		const readOnly = Boolean(opts?.readOnly);
		if (this.runtimeHandle?.registerDynamicMount && this.vsock) {
			const slot = `m${this.nextDynMountId++}`;
			this.runtimeHandle.registerDynamicMount(slot, normFs, readOnly);
			let res;
			try {
				res = await this.exec("kwbox", ["mount", slot, normPath, readOnly ? "ro" : "rw"]);
			} catch (err) {
				this.runtimeHandle.unregisterDynamicMount?.(slot);
				throw err;
			}
			if (res.code !== 0) {
				this.runtimeHandle.unregisterDynamicMount?.(slot);
				const msg = (res.stderr || `mount ${normPath} failed`).trim();
				const codeMatch = msg.match(/^(EBUSY|ENOTDIR|ENOENT|EACCES|EINVAL|EIO)\b/);
				throw new MountError((codeMatch?.[1] ?? "EIO") as never, msg);
			}
			this.dynamicMountSlots.set(normPath, slot);
		}
		this.mountBackends.add(normFs);
		this.mountMgr.mount(normPath, normFs, opts);
		const self = this;
		return {
			path: normPath,
			readonly: readOnly,
			get mounted() {
				return self.mountMgr.mounts.has(normPath);
			},
			unmount: () => self.umount(normPath),
		};
	}

	async umount(path: string): Promise<void> {
		if (this.stopped) {
			throw new MountError("ECONNABORTED", "umount() on a stopped kernel");
		}
		const normPath = path === "/" ? "/" : `/${path.replace(/^\/+|\/+$/g, "")}`;
		const slot = this.dynamicMountSlots.get(normPath);
		if (slot && this.vsock) {
			const res = await this.exec("kwbox", ["umount", normPath]);
			if (res.code !== 0) {
				const msg = (res.stderr || `umount ${normPath} failed`).trim();
				const codeMatch = msg.match(/^(EBUSY|ENOTDIR|ENOENT|EACCES|EINVAL|EIO)\b/);
				throw new MountError((codeMatch?.[1] ?? "EIO") as never, msg);
			}
			this.dynamicMountSlots.delete(normPath);
			this.runtimeHandle?.unregisterDynamicMount?.(slot);
		}
		this.mountMgr.umount(normPath);
	}

	async connect(port: number, opts: { signal?: AbortSignal } = {}): Promise<ByteDuplex> {
		if (this.stopped) {
			throw new PtyError("ECONNABORTED", "connect() on a stopped kernel");
		}
		if (opts.signal?.aborted) {
			throw new PtyError("ABORTED", "connect() aborted");
		}
		if (!this.vsock) {
			throw new PtyError("ENODEV", "connect() requires vsock");
		}
		return this.commandTable.gate(() =>
			connectOn(this.vsock as unknown as Vsock, port, opts),
		);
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
	if (opts.disks && opts.disks.length > 16) {
		throw new BootError("boot", `Too many disks (${opts.disks.length} > 16)`);
	}
	if (opts.restore) {
		const targetCpus = opts.cpus ?? opts.restore.cpus ?? 1;
		const cpuErr = snapshotCpuMismatch(opts.restore, targetCpus);
		if (cpuErr) {
			throw new BootError("boot", `snapshot: ${cpuErr}`);
		}
		const savedMounts = (opts.restore.devices as Record<string, unknown> | undefined)?.wasysMounts as WasysMountSnapshotEntry[] | undefined;
		if (Array.isArray(savedMounts) && savedMounts.length > 0) {
			const given = new Map<string, { fs: HostFs | PosixFs | FsTree; readOnly: boolean }>();
			if (opts.mounts) {
				if (Array.isArray(opts.mounts)) {
					for (const m of opts.mounts) {
						given.set(normalizeMountPath(m.path), { fs: m.fs, readOnly: Boolean(m.readOnly) });
					}
				} else {
					for (const [p, entry] of Object.entries(opts.mounts)) {
						const normP = normalizeMountPath(p);
						if (entry && typeof entry === "object" && "fs" in entry && (entry as { fs?: unknown }).fs) {
							const m = entry as { fs: HostFs | PosixFs | FsTree; readOnly?: boolean };
							given.set(normP, { fs: m.fs, readOnly: Boolean(m.readOnly) });
						} else {
							given.set(normP, { fs: entry as HostFs | PosixFs | FsTree, readOnly: false });
						}
					}
				}
			}
			for (const sm of savedMounts) {
				const normP = normalizeMountPath(sm.path);
				const match = given.get(normP);
				if (!match) {
					throw new BootError("mount", `snapshot: the snapshot has a host file system at ${normP}, which this machine is not given`);
				}
				if (!sm.readOnly && match.readOnly) {
					throw new BootError("mount", `snapshot: ${normP} is not read-only in the snapshot`);
				}
				if (sm.readOnly && !match.readOnly) {
					throw new BootError("mount", `snapshot: ${normP} is read-only in the snapshot`);
				}
			}
			// Wrap restored mounts for ESTALE detection of files deleted between snapshot and restore.
			const wrappedMounts: Record<string, { fs: HostFs | PosixFs; readOnly: boolean }> = {};
			for (const [p, entry] of given.entries()) {
				const saved = savedMounts.find((s) => normalizeMountPath(s.path) === p);
				const normFs = normalizeMountFs(entry.fs);
				wrappedMounts[p] = {
					fs: wrapRestoredMountFs(normFs, saved?.files),
					readOnly: entry.readOnly,
				};
			}
			opts = {
				...opts,
				cpus: targetCpus,
				mounts: wrappedMounts,
			};
		} else if (opts.cpus === undefined && opts.restore.cpus) {
			opts = { ...opts, cpus: targetCpus };
		}
	}
	parseCommands(opts.commands, opts.vsock !== false);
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

	const progress = (p: Parameters<NonNullable<CreateKernelOptions["onProgress"]>>[0]) => {
		try {
			opts.onProgress?.(p);
		} catch {
			// Match unkernel: a throwing onProgress callback must not abort boot.
		}
	};
	const kernelSrc = resolvedOpts.kernel ?? opts.module;
	let kernelImage;
	if (kernelSrc) {
		progress({ stage: "compile" });
		const { module: mod, bytes } = await loadKernelImage(kernelSrc, {
			readFile: platform.readFile,
			signal: resolvedOpts.signal,
		});
		if (resolvedOpts.runtime && !bytes) {
			throw new BootError("compile", "Live boot requires kernel bytes to read memory limits. Provide a URL, bytes or a module from loadKernelModule().");
		}
		if (bytes) kernelImage = { module: mod, bytes };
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
	progress({ stage: "compiled", ms: Math.round(compileMs), memory64: vm.memory64 });
	progress({ stage: "memory", memoryMiB: vm.memoryMiB });
	progress({ stage: "instantiate" });
	try {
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
			resolvedOpts.cmdline === undefined &&
			(resolvedOpts.zram || resolvedOpts.zswap || resolvedOpts.aslr || (resolvedOpts.cpus ?? 1) === 1)
				? { ...resolvedOpts, cmdline: vm.cmdline }
				: resolvedOpts;
		const handle = await bootWithRuntime(
			runtimeMod,
			{ ...runtimeOpts, kernelImage },
			mountMgr,
			vm.codeArena,
			(bytes) => vm.emitOutput(bytes),
			(res) => vm.finishWithExit(res),
			{
				display: vm.display as DisplayHost | undefined,
				input: vm.evdev,
				gpu: vm.gpu as GpuHost | undefined,
				sound: vm.sound as SoundHost | undefined,
				soundIn: vm.soundIn as SoundInHost | undefined,
				serial: vm.serial as SerialHost | undefined,
				setSerialSink: (sink) => {
					vm.serialUpSink = sink;
				},
				vsock: vm.vsock,
				createNetBackend: platform.createNetBackend ? () => platform.createNetBackend!() as never : undefined,
				loadTailscale: platform.tailscale,
				onBlockStats: (d) => vm.recordBlockIo(d),
				onNetStats: (d) => vm.recordNetIo(d),
			},
		);
		vm.attachRuntime(handle);
		}
	} catch (err) {
		// A failed boot must not leak the half-attached instance's device hosts,
		// mount backends or output stream: tear the instance down before rethrowing.
		vm.finishWithExit({ kind: "stopped", code: 1, reason: err instanceof Error ? err.message : String(err) });
		throw err;
	}
	progress({ stage: "start", cmdline: vm.cmdline });
	return vm;
}

export { MemFs, MountManager };
