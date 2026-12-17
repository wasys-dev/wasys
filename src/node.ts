import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createKernelOn } from "./core/kernel.ts";
import { loadBytes as coreLoadBytes, loadKernelModule as coreLoadKernelModule } from "./core/load.ts";
import { WasysMultiArchRuntime, type MultiArchCompiledProgram, type SparseMemorySegment } from "./core/multiarch.ts";
import type {
	BlockDevice,
	BytesSource,
	CreateKernelOptions,
	ExecResult,
	FileStat,
	GuestArch,
	HostFs,
	KernelInstance,
	KernelSource,
	LoadOptions,
	MultiArchOption,
	NetBackend,
	Platform,
} from "./core/types.ts";

export * from "./core/index.ts";

export interface OpenDiskOptions {
	readOnly?: boolean;
}

export class FileDisk implements BlockDevice {
	readonly sectorSize = 512;
	readonly sizeBytes: number;
	readonly readOnly: boolean;
	private readonly fd: number;

	constructor(filePath: string, opts: OpenDiskOptions = {}) {
		this.readOnly = opts.readOnly ?? false;
		this.fd = fs.openSync(filePath, this.readOnly ? "r" : "r+");
		this.sizeBytes = fs.fstatSync(this.fd).size;
	}

	read(offset: number, length: number): Uint8Array {
		const buf = new Uint8Array(length);
		fs.readSync(this.fd, buf, 0, length, offset);
		return buf;
	}

	write(offset: number, data: Uint8Array): void {
		if (this.readOnly) {
			throw new Error("EROFS: read-only disk");
		}
		fs.writeSync(this.fd, data, 0, data.byteLength, offset);
	}

	flush(): void {
		fs.fsyncSync(this.fd);
	}

	close(): void {
		fs.closeSync(this.fd);
	}
}

export function openDisk(filePath: string, opts?: OpenDiskOptions): FileDisk {
	return new FileDisk(filePath, opts);
}

/**
 * Expose a host directory as a `HostFs` for `createKernel({ mounts: { "/mnt": nodeFs(...) } })` or `vm.mount()`.
 */
export function nodeFs(rootDir: string): HostFs {
	const root = path.resolve(rootDir);
	const resolveSafe = (rel: string) => {
		const clean = rel.replace(/^\/+/, "");
		const full = path.resolve(root, clean);
		if (full !== root && !full.startsWith(root + path.sep)) {
			throw Object.assign(new Error(`EACCES: path escapes root ${rootDir}`), { code: "EACCES" });
		}
		return full;
	};

	return {
		async readFile(p: string): Promise<Uint8Array> {
			return new Uint8Array(await fsp.readFile(resolveSafe(p)));
		},
		async writeFile(p: string, data: Uint8Array): Promise<void> {
			await fsp.writeFile(resolveSafe(p), data);
		},
		async mkdir(p: string, opts?: { recursive?: boolean }): Promise<void> {
			await fsp.mkdir(resolveSafe(p), opts);
		},
		async readdir(p: string): Promise<string[]> {
			return fsp.readdir(resolveSafe(p));
		},
		async stat(p: string): Promise<FileStat> {
			const st = await fsp.lstat(resolveSafe(p));
			return {
				type: st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "dir" : "file",
				size: st.size,
				mode: st.mode,
				mtimeMs: st.mtimeMs,
			};
		},
		async unlink(p: string): Promise<void> {
			await fsp.unlink(resolveSafe(p));
		},
		async rename(oldPath: string, newPath: string): Promise<void> {
			await fsp.rename(resolveSafe(oldPath), resolveSafe(newPath));
		},
	};
}

export function directBackend(): NetBackend {
	return {
		kind: "direct",
		async close() {},
	};
}

export interface FetchDistroOptions {
	cacheDir?: string;
}

export async function fetchDistro(name: string, opts: FetchDistroOptions = {}): Promise<string> {
	const cacheDir = opts.cacheDir ?? process.env.WASYS_CACHE_DIR ?? path.join(os.homedir(), ".cache", "wasys");
	await fsp.mkdir(cacheDir, { recursive: true });
	const candidate = path.join(cacheDir, `${name}.erofs`);
	if (fs.existsSync(candidate)) {
		return candidate;
	}
	throw new Error(`Distro image '${name}' not found in cache (${candidate}). Pass a local disk path or URL.`);
}

function findMultiArchCompiler(opts?: MultiArchOption): string {
	if (opts?.compilerPath) return opts.compilerPath;
	if (process.env.WASYS_JIT_BIN) return process.env.WASYS_JIT_BIN;
	if (process.env.WAFEX_MULTIARCH_BIN) return process.env.WAFEX_MULTIARCH_BIN;
	return "wafex-multiarch";
}

class MultiArchServerClient {
	private proc: ChildProcessWithoutNullStreams | null = null;
	private buf = "";
	private pending: Array<{ resolve: (line: string) => void; reject: (err: Error) => void }> = [];
	private readonly bin: string;

	constructor(bin: string) {
		this.bin = bin;
	}

	private ensureStarted(): ChildProcessWithoutNullStreams {
		if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
			return this.proc;
		}
		const p = spawn(this.bin, ["--server"], { stdio: ["pipe", "pipe", "pipe"] });
		p.unref();
		p.stdout.setEncoding("utf8");
		p.stdout.on("data", (chunk: string) => {
			this.buf += chunk;
			while (true) {
				const nl = this.buf.indexOf("\n");
				if (nl < 0) break;
				const line = this.buf.slice(0, nl).trim();
				this.buf = this.buf.slice(nl + 1);
				const next = this.pending.shift();
				if (this.pending.length === 0) {
					this.proc?.unref();
				}
				next?.resolve(line);
			}
		});
		p.on("exit", (code) => {
			while (this.pending.length > 0) {
				this.pending.shift()?.reject(new Error(`wafex-multiarch --server exited (${code})`));
			}
			this.proc = null;
		});
		this.proc = p;
		return p;
	}

	request(cmd: string): Promise<string> {
		const p = this.ensureStarted();
		p.ref();
		return new Promise<string>((resolve, reject) => {
			this.pending.push({ resolve, reject });
			p.stdin.write(cmd + "\n");
		});
	}

	close(): void {
		if (this.proc && !this.proc.killed) {
			try {
				this.proc.stdin.end("QUIT\n");
			} catch {
				// ignore
			}
			this.proc.kill();
			this.proc = null;
		}
	}
}

const serverClients = new Map<string, MultiArchServerClient>();

export function shutdownMultiArchServers(): void {
	for (const client of serverClients.values()) {
		client.close();
	}
	serverClients.clear();
}

function getServerClient(bin: string): MultiArchServerClient {
	let client = serverClients.get(bin);
	if (!client) {
		client = new MultiArchServerClient(bin);
		serverClients.set(bin, client);
	}
	return client;
}

function decodeSparseSegments(buf: Uint8Array): SparseMemorySegment[] {
	const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	const count = dv.getUint32(0, true);
	const segs: SparseMemorySegment[] = [];
	let pos = 4;
	for (let i = 0; i < count; i++) {
		const offset = Number(dv.getBigUint64(pos, true));
		const len = dv.getUint32(pos + 8, true);
		pos += 12;
		segs.push({ offset, bytes: buf.subarray(pos, pos + len) });
		pos += len;
	}
	return segs;
}

interface MultiArchNapiBinding {
	compileElf(elfBytes: Uint8Array): {
		handleId: number;
		meta: MultiArchCompiledProgram["meta"];
		wasmBytes: Uint8Array;
		sparseSegments: SparseMemorySegment[];
	};
	compileRegion(handleId: number, pc: bigint): Uint8Array;
	releaseHandle(handleId: number): void;
}

const napiCache = new Map<string, MultiArchNapiBinding | null>();

function tryLoadMultiArchNapi(binPath: string): MultiArchNapiBinding | null {
	const candidate =
		process.env.WAFEX_MULTIARCH_NAPI ??
		path.join(path.dirname(binPath), "wafex_multiarch.node");
	if (napiCache.has(candidate)) return napiCache.get(candidate)!;
	if (!fs.existsSync(candidate)) {
		napiCache.set(candidate, null);
		return null;
	}
	try {
		const req = createRequire(import.meta.url);
		const loaded = req(candidate) as MultiArchNapiBinding;
		if (typeof loaded?.compileElf === "function") {
			napiCache.set(candidate, loaded);
			return loaded;
		}
	} catch {
		// Fall back to --server subprocess
	}
	napiCache.set(candidate, null);
	return null;
}

interface CachedElfArtifact {
	mtimeMs: number;
	size: number;
	meta: MultiArchCompiledProgram["meta"];
	wasmModule: WebAssembly.Module;
	sparseSegments?: SparseMemorySegment[];
	memBytes?: Uint8Array;
	regionModules: Map<bigint, WebAssembly.Module>;
	napiHandleId?: number;
	napi?: MultiArchNapiBinding | null;
}

const elfArtifactCache = new Map<string, CachedElfArtifact>();

async function execHostElfNode(
	arch: GuestArch,
	elfPathOrBytes: string | Uint8Array,
	_argv: string[],
	_env: string[],
	opts?: MultiArchOption,
	onStats?: (stats: { blocksCompiled: number; compileMs: number; indirectMisses: number; directHits: number; syscalls: number }) => void,
): Promise<ExecResult<Uint8Array>> {
	const emitStats = (rt: WasysMultiArchRuntime) => {
		onStats?.({ ...rt.stats, syscalls: rt.syscallCount });
	};
	if (opts?.backend) {
		const compiled = await opts.backend.compileElf(elfPathOrBytes, arch);
		const runtime = new WasysMultiArchRuntime(compiled.meta.arch ?? arch);
		const res = await runtime.executeProgram(compiled, {
			compileBlock: async (pc: bigint) => {
				const bytes = await opts.backend!.compileBlock(elfPathOrBytes, pc);
				return WebAssembly.compile(bytes as BufferSource);
			},
		});
		emitStats(runtime);
		return res;
	}
	const bin = findMultiArchCompiler(opts);
	const useServer = opts?.server !== false;
	const napi = useServer ? tryLoadMultiArchNapi(bin) : null;

	if (typeof elfPathOrBytes === "string" && useServer) {
		const st = await fsp.stat(elfPathOrBytes);
		const cached = elfArtifactCache.get(elfPathOrBytes);
		if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
			const runtime = new WasysMultiArchRuntime(cached.meta.arch ?? arch);
			const res = await runtime.executeProgram(
				{
					meta: cached.meta,
					wasmModule: cached.wasmModule,
					sparseSegments: cached.sparseSegments,
					memBytes: cached.memBytes,
					guestMemSize: cached.meta.guestMemSize,
				},
				{
					compileBlock: async (pc: bigint) => {
						const hit = cached.regionModules.get(pc);
						if (hit) return hit;
						if (cached.napi && cached.napiHandleId !== undefined) {
							const bytes = cached.napi.compileRegion(cached.napiHandleId, pc);
							const mod = await WebAssembly.compile(bytes as BufferSource);
							cached.regionModules.set(pc, mod);
							return mod;
						}
						const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-reg-"));
						try {
							const regWasmPath = path.join(tmpDir, `r_${pc.toString(16)}.wasm`);
							const client = getServerClient(bin);
							const resp = await client.request(
								`REGION ${cached.meta.arch ?? arch} ${elfPathOrBytes}.sseg ${cached.meta.guestMemBaseVAddr} 0x${pc.toString(16)} ${regWasmPath}`,
							);
							if (!resp.startsWith("OK")) {
								throw new Error(`wafex-multiarch REGION failed: ${resp}`);
							}
							const bytes = new Uint8Array(await fsp.readFile(regWasmPath));
							const mod = await WebAssembly.compile(bytes as BufferSource);
							cached.regionModules.set(pc, mod);
							return mod;
						} finally {
							await fsp.rm(tmpDir, { recursive: true, force: true });
						}
					},
				},
			);
			emitStats(runtime);
			return res;
		}
	}

	if (napi) {
		const elfBytes = typeof elfPathOrBytes === "string"
			? new Uint8Array(await fsp.readFile(elfPathOrBytes))
			: elfPathOrBytes;
		const compiledNapi = napi.compileElf(elfBytes);
		const wasmModule = await WebAssembly.compile(compiledNapi.wasmBytes as BufferSource);
		const regionModules = new Map<bigint, WebAssembly.Module>();
		let keepHandle = false;
		if (typeof elfPathOrBytes === "string") {
			const st = await fsp.stat(elfPathOrBytes);
			elfArtifactCache.set(elfPathOrBytes, {
				mtimeMs: st.mtimeMs,
				size: st.size,
				meta: compiledNapi.meta,
				wasmModule,
				sparseSegments: compiledNapi.sparseSegments,
				regionModules,
				napiHandleId: compiledNapi.handleId,
				napi,
			});
			keepHandle = true;
		}
		try {
			const runtime = new WasysMultiArchRuntime(compiledNapi.meta.arch ?? arch);
			const res = await runtime.executeProgram(
				{
					meta: compiledNapi.meta,
					wasmModule,
					sparseSegments: compiledNapi.sparseSegments,
					guestMemSize: compiledNapi.meta.guestMemSize,
				},
				{
					compileBlock: async (pc: bigint) => {
						const hit = regionModules.get(pc);
						if (hit) return hit;
						const bytes = napi.compileRegion(compiledNapi.handleId, pc);
						const mod = await WebAssembly.compile(bytes as BufferSource);
						regionModules.set(pc, mod);
						return mod;
					},
				},
			);
			emitStats(runtime);
			return res;
		} finally {
			if (!keepHandle) {
				napi.releaseHandle(compiledNapi.handleId);
			}
		}
	}

	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-ma-"));
	try {
		const elfPath =
			typeof elfPathOrBytes === "string"
				? elfPathOrBytes
				: path.join(tmpDir, "guest.elf");
		if (typeof elfPathOrBytes !== "string") {
			await fsp.writeFile(elfPath, elfPathOrBytes);
		}
		const wasmPath = path.join(tmpDir, "prog.wasm");
		const memPath = path.join(tmpDir, useServer ? "prog.sseg" : "prog.mem");
		const metaPath = path.join(tmpDir, "prog.meta.json");

		if (useServer) {
			const client = getServerClient(bin);
			const resp = await client.request(`ELF_SPARSE ${elfPath} ${wasmPath} ${memPath} ${metaPath}`);
			if (!resp.startsWith("OK")) {
				throw new Error(`wafex-multiarch ELF_SPARSE failed: ${resp}`);
			}
		} else {
			execFileSync(bin, ["--compile-elf", elfPath, wasmPath, memPath, metaPath], { stdio: "pipe" });
		}

		const meta = JSON.parse(await fsp.readFile(metaPath, "utf8"));
		const wasmBytes = new Uint8Array(await fsp.readFile(wasmPath));
		const wasmModule = await WebAssembly.compile(wasmBytes as BufferSource);
		const rawMem = new Uint8Array(await fsp.readFile(memPath));
		const sparseSegments = useServer ? decodeSparseSegments(rawMem) : undefined;
		const memBytes = useServer ? undefined : rawMem;

		let regionModules = new Map<bigint, WebAssembly.Module>();
		if (typeof elfPathOrBytes === "string" && useServer) {
			const st = await fsp.stat(elfPathOrBytes);
			elfArtifactCache.set(elfPathOrBytes, {
				mtimeMs: st.mtimeMs,
				size: st.size,
				meta,
				wasmModule,
				sparseSegments,
				memBytes,
				regionModules,
			});
		}

		const compiled: MultiArchCompiledProgram = {
			meta,
			wasmModule,
			sparseSegments,
			memBytes,
			guestMemSize: meta.guestMemSize,
		};

		const runtime = new WasysMultiArchRuntime(meta.arch ?? arch);
		const res = await runtime.executeProgram(compiled, {
			compileBlock: async (pc: bigint) => {
				const cachedHit = regionModules.get(pc);
				if (cachedHit) return cachedHit;
				const regWasmPath = path.join(tmpDir, `r_${pc.toString(16)}.wasm`);
				if (useServer) {
					const client = getServerClient(bin);
					const resp = await client.request(
						`REGION ${meta.arch ?? arch} ${memPath} ${meta.guestMemBaseVAddr} 0x${pc.toString(16)} ${regWasmPath}`,
					);
					if (!resp.startsWith("OK")) {
						throw new Error(`wafex-multiarch REGION failed: ${resp}`);
					}
				} else {
					execFileSync(
						bin,
						["--compile-region", meta.arch ?? arch, memPath, meta.guestMemBaseVAddr, `0x${pc.toString(16)}`, regWasmPath],
						{ stdio: "pipe" },
					);
				}
				const bytes = new Uint8Array(await fsp.readFile(regWasmPath));
				const mod = await WebAssembly.compile(bytes as BufferSource);
				regionModules.set(pc, mod);
				return mod;
			},
		});
		emitStats(runtime);
		return res;
	} finally {
		await fsp.rm(tmpDir, { recursive: true, force: true });
	}
}

const nodePlatform: Platform = {
	name: "node",
	defaultMemoryMiB: () => 256,
	readFile: async (src: URL | string) => {
		const p = src instanceof URL ? (src.protocol === "file:" ? fileURLToPath(src) : null) : src;
		if (!p || p.startsWith("http://") || p.startsWith("https://")) return undefined;
		return new Uint8Array(await fsp.readFile(p));
	},
	execHostElf: execHostElfNode,
};

export function loadKernelModule(src: KernelSource, opts: LoadOptions = {}): Promise<WebAssembly.Module> {
	return coreLoadKernelModule(src, { readFile: nodePlatform.readFile, ...opts });
}

export function loadBytes(src: BytesSource, opts: LoadOptions = {}): Promise<Uint8Array> {
	return coreLoadBytes(src, { readFile: nodePlatform.readFile, ...opts });
}

export function createKernel(opts: CreateKernelOptions = {}): Promise<KernelInstance> {
	return createKernelOn(nodePlatform, opts);
}
