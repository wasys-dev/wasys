import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createKernelOn } from "./core/kernel.ts";
import { loadBytes as coreLoadBytes, loadKernelModule as coreLoadKernelModule } from "./core/load.ts";
import { WasysMultiArchRuntime, type MultiArchCompiledProgram } from "./core/multiarch.ts";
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
	if (process.env.WAFEX_MULTIARCH_BIN) return process.env.WAFEX_MULTIARCH_BIN;
	const localSibling = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "fex-wasm-jit", "build-host", "wafex-multiarch");
	if (fs.existsSync(localSibling)) return localSibling;
	return "wafex-multiarch";
}

async function execHostElfNode(
	arch: GuestArch,
	elfPathOrBytes: string | Uint8Array,
	_argv: string[],
	_env: string[],
	opts?: MultiArchOption,
): Promise<ExecResult<Uint8Array>> {
	const bin = findMultiArchCompiler(opts);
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
		const memPath = path.join(tmpDir, "prog.mem");
		const metaPath = path.join(tmpDir, "prog.meta.json");

		execFileSync(bin, ["--compile-elf", elfPath, wasmPath, memPath, metaPath], { stdio: "pipe" });

		const meta = JSON.parse(await fsp.readFile(metaPath, "utf8"));
		const wasmBytes = new Uint8Array(await fsp.readFile(wasmPath));
		const memBytes = new Uint8Array(await fsp.readFile(memPath));
		const compiled: MultiArchCompiledProgram = { meta, wasmBytes, memBytes };

		const runtime = new WasysMultiArchRuntime(meta.arch ?? arch);
		return await runtime.executeProgram(compiled, {
			compileBlock: async (pc: bigint) => {
				const blkWasmPath = path.join(tmpDir, `b_${pc.toString(16)}.wasm`);
				execFileSync(bin, ["--compile-block", elfPath, `0x${pc.toString(16)}`, blkWasmPath], {
					stdio: "pipe",
				});
				return new Uint8Array(await fsp.readFile(blkWasmPath));
			},
		});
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
