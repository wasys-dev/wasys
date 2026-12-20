import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createNodeAssetResolver } from "@wasys-dev/core/node";

import { createKernelWithBackend, ensureWasysBackendRegistered } from "./core/backend.ts";
import { normalizeDistroArch } from "./core/binary.ts";
import { createKernelOn, type KernelInstance } from "./core/kernel.ts";
import { createInProcessWorkerTransport, createWorkerKernel, type WorkerKernel } from "./core/worker-kernel.ts";
import { fetchDistroFrom } from "./node/distro-fetch.ts";
import { directBackend } from "./node/net.ts";
import { decodeKwsparse, gunzipIfNeeded } from "@wasys-dev/unkernel/core/internals";
import { loadBytes as coreLoadBytes, loadKernelModule as coreLoadKernelModule } from "./core/load.ts";
import type {
	BlockDevice,
	BytesSource,
	CreateKernelOptions,
	DistroArch,
	DistroImage,
	FileStat,
	HostFs,
	KernelSource,
	LoadOptions,
	Platform,
	WorkerOption,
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
	private closed = false;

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
		if (!this.closed) {
			fs.fsyncSync(this.fd);
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		fs.closeSync(this.fd);
	}
}

export function openDisk(filePath: string, opts?: OpenDiskOptions): FileDisk {
	return new FileDisk(filePath, opts);
}

export interface NodeHostFsOptions {
	readOnly?: boolean;
	/** Maximum simultaneously open host FileHandles for lazy openRead() LRU caching (default 64). */
	maxOpenReadHandles?: number;
}

/**
 * Expose a host directory as a `HostFs` for `createKernel({ mounts: { "/mnt": nodeFs(...) } })` or `vm.mount()`.
 */
export function nodeFs(rootDir: string, opts: NodeHostFsOptions = {}): HostFs {
	const root = path.resolve(rootDir);
	const readOnly = opts.readOnly ?? false;
	const maxOpenReadHandles = Math.max(1, Math.floor(opts.maxOpenReadHandles ?? 64));
	const openReadLru = new Map<object, { fh?: fsp.FileHandle; closeRaw(): Promise<void> }>();
	const ensureWritable = () => {
		if (readOnly) {
			throw Object.assign(new Error(`EROFS: read-only host mount ${rootDir}`), { code: "EROFS" });
		}
	};
	const resolveSafe = (rel: string) => {
		const clean = rel.replace(/^\/+/, "");
		const full = path.resolve(root, clean);
		if (full !== root && !full.startsWith(root + path.sep)) {
			throw Object.assign(new Error(`EACCES: path escapes root ${rootDir}`), { code: "EACCES" });
		}
		return full;
	};
	const isInside = (candidate: string, base: string) => candidate === base || candidate.startsWith(base + path.sep);
	const getRealRoot = async () => {
		try {
			return await fsp.realpath(root);
		} catch {
			return root;
		}
	};
	const resolveRealWithinRoot = async (full: string, followFinal: boolean): Promise<string> => {
		const realRoot = await getRealRoot();
		if (followFinal) {
			const tail: string[] = [];
			let cursor = full;
			while (true) {
				try {
					const realCursor = await fsp.realpath(cursor);
					const resolved = tail.length > 0 ? path.join(realCursor, ...tail) : realCursor;
					if (!isInside(resolved, realRoot)) {
						throw Object.assign(new Error(`EACCES: path escapes root ${rootDir}`), { code: "EACCES" });
					}
					return resolved;
				} catch (err) {
					const code = (err as NodeJS.ErrnoException)?.code;
					if (code === "EACCES" && (err as Error).message.includes("escapes root")) {
						throw err;
					}
					if (code !== "ENOENT") {
						throw err;
					}
					// Catch dangling symlinks whose target escapes rootDir.
					if (tail.length === 0) {
						try {
							const lst = await fsp.lstat(cursor);
							if (lst.isSymbolicLink()) {
								const linkTarget = await fsp.readlink(cursor);
								const parentReal = await resolveRealWithinRoot(path.dirname(cursor), true);
								const targetFull = path.resolve(parentReal, linkTarget);
								if (!isInside(targetFull, realRoot)) {
									throw Object.assign(new Error(`EACCES: symlink target escapes root ${rootDir}`), { code: "EACCES" });
								}
								return targetFull;
							}
						} catch (lerr) {
							const lcode = (lerr as NodeJS.ErrnoException)?.code;
							if (lcode === "EACCES" && (lerr as Error).message.includes("escapes root")) {
								throw lerr;
							}
						}
					}
					const parent = path.dirname(cursor);
					if (parent === cursor) {
						throw err;
					}
					tail.unshift(path.basename(cursor));
					cursor = parent;
				}
			}
		} else {
			if (full === root) return realRoot;
			const parentReal = await resolveRealWithinRoot(path.dirname(full), true);
			const resolved = path.join(parentReal, path.basename(full));
			if (!isInside(resolved, realRoot)) {
				throw Object.assign(new Error(`EACCES: path escapes root ${rootDir}`), { code: "EACCES" });
			}
			return resolved;
		}
	};

	return {
		async readFile(p: string): Promise<Uint8Array> {
			const full = await resolveRealWithinRoot(resolveSafe(p), true);
			return new Uint8Array(await fsp.readFile(full));
		},
		async readRange(p: string, offset: number, length: number): Promise<Uint8Array> {
			const off = Math.max(0, Math.floor(offset));
			const len = Math.max(0, Math.floor(length));
			if (len === 0) return new Uint8Array(0);
			const full = await resolveRealWithinRoot(resolveSafe(p), true);
			const fh = await fsp.open(full, "r");
			try {
				const buf = new Uint8Array(len);
				const { bytesRead } = await fh.read(buf, 0, len, off);
				return bytesRead === len ? buf : buf.slice(0, bytesRead);
			} finally {
				await fh.close();
			}
		},
		async openRead(p: string) {
			// Validate containment upfront (C1) without calling fsp.open() eagerly so
			// write-only (chmod 0200 / O_WRONLY) files succeed at open() time.
			await resolveRealWithinRoot(resolveSafe(p), true);
			let closed = false;
			let pendingOpen: Promise<fsp.FileHandle> | undefined;
			const entry: { fh?: fsp.FileHandle; closeRaw(): Promise<void> } = {
				fh: undefined,
				async closeRaw() {
					const fh = entry.fh;
					entry.fh = undefined;
					if (fh) {
						await fh.close().catch(() => {});
					}
				},
			};
			const evictIfNeeded = async () => {
				while (openReadLru.size >= maxOpenReadHandles) {
					const oldestKey = openReadLru.keys().next().value;
					if (oldestKey === undefined) break;
					const oldest = openReadLru.get(oldestKey);
					openReadLru.delete(oldestKey);
					if (oldest) {
						await oldest.closeRaw();
					}
				}
			};
			const ensureOpen = async (): Promise<fsp.FileHandle> => {
				if (closed) {
					throw Object.assign(new Error(`EBADF: read handle closed for ${p}`), { code: "EBADF" });
				}
				if (entry.fh) {
					openReadLru.delete(entry);
					openReadLru.set(entry, entry);
					return entry.fh;
				}
				if (!pendingOpen) {
					pendingOpen = (async () => {
						const full = await resolveRealWithinRoot(resolveSafe(p), true);
						await evictIfNeeded();
						const fh = await fsp.open(full, "r");
						if (closed) {
							await fh.close().catch(() => {});
							throw Object.assign(new Error(`EBADF: read handle closed for ${p}`), { code: "EBADF" });
						}
						// Re-check LRU cap after async open so concurrent opens cannot exceed maxOpenReadHandles.
						await evictIfNeeded();
						entry.fh = fh;
						openReadLru.set(entry, entry);
						return fh;
					})().finally(() => {
						pendingOpen = undefined;
					});
				}
				return pendingOpen;
			};
			return {
				async read(offset: number, length: number): Promise<Uint8Array> {
					const off = Math.max(0, Math.floor(offset));
					const len = Math.max(0, Math.floor(length));
					if (len === 0) return new Uint8Array(0);
					const fh = await ensureOpen();
					const buf = new Uint8Array(len);
					const { bytesRead } = await fh.read(buf, 0, len, off);
					return bytesRead === len ? buf : buf.slice(0, bytesRead);
				},
				async close(): Promise<void> {
					if (closed) return;
					closed = true;
					openReadLru.delete(entry);
					await entry.closeRaw();
				},
			};
		},
		async writeFile(p: string, data: Uint8Array): Promise<void> {
			ensureWritable();
			const full = await resolveRealWithinRoot(resolveSafe(p), true);
			await fsp.writeFile(full, data);
		},
		async writeRange(p: string, offset: number, data: Uint8Array): Promise<number> {
			ensureWritable();
			const off = Math.max(0, Math.floor(offset));
			const full = await resolveRealWithinRoot(resolveSafe(p), true);
			let fh: fsp.FileHandle;
			try {
				fh = await fsp.open(full, "r+");
			} catch (err) {
				if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
					throw err;
				}
				fh = await fsp.open(full, "w+");
			}
			try {
				if (data.byteLength === 0) return 0;
				const { bytesWritten } = await fh.write(data, 0, data.byteLength, off);
				return bytesWritten;
			} finally {
				await fh.close();
			}
		},
		async mkdir(p: string, mkdirOpts?: { recursive?: boolean }): Promise<void> {
			ensureWritable();
			const full = await resolveRealWithinRoot(resolveSafe(p), true);
			await fsp.mkdir(full, mkdirOpts);
		},
		async readdir(p: string): Promise<string[]> {
			const full = await resolveRealWithinRoot(resolveSafe(p), true);
			return fsp.readdir(full);
		},
		async stat(p: string): Promise<FileStat> {
			const full = await resolveRealWithinRoot(resolveSafe(p), false);
			const st = await fsp.lstat(full);
			return {
				type: st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "dir" : "file",
				size: st.size,
				mode: st.mode,
				mtimeMs: st.mtimeMs,
			};
		},
		async unlink(p: string): Promise<void> {
			ensureWritable();
			const full = await resolveRealWithinRoot(resolveSafe(p), false);
			await fsp.unlink(full);
		},
		async rename(oldPath: string, newPath: string): Promise<void> {
			ensureWritable();
			const oldFull = await resolveRealWithinRoot(resolveSafe(oldPath), false);
			const newFull = await resolveRealWithinRoot(resolveSafe(newPath), false);
			await fsp.rename(oldFull, newFull);
		},
		async symlink(target: string, linkPath: string): Promise<void> {
			ensureWritable();
			const linkFull = await resolveRealWithinRoot(resolveSafe(linkPath), false);
			const realRoot = await getRealRoot();
			if (path.isAbsolute(target)) {
				const resolvedAbs = path.resolve(target);
				if (!isInside(resolvedAbs, realRoot)) {
					throw Object.assign(new Error(`EACCES: symlink target escapes root ${rootDir}`), { code: "EACCES" });
				}
			} else {
				const resolvedRel = path.resolve(path.dirname(linkFull), target);
				if (!isInside(resolvedRel, realRoot)) {
					throw Object.assign(new Error(`EACCES: symlink target escapes root ${rootDir}`), { code: "EACCES" });
				}
			}
			await fsp.symlink(target, linkFull);
		},
		async readlink(p: string): Promise<string> {
			const full = await resolveRealWithinRoot(resolveSafe(p), false);
			return fsp.readlink(full);
		},
	};
}

export const createNodeHostFs = nodeFs;

export { directBackend } from "./node/net.ts";
export { cliCamera } from "@wasys-dev/unkernel/node/internals";
export { hostMode as posixHostMode, nodeFs as nodePosixFs } from "@wasys-dev/unkernel/node/internals";
export { WavSink, cliSound, cliSoundIn, readWavMono, samplesSource, toneSource } from "@wasys-dev/unkernel/node/internals";
export { readFd } from "@wasys-dev/unkernel/node/internals";
export { spawnNodeSampler } from "@wasys-dev/unkernel/node/internals";
export { distroFetcher, fetchDistroFrom, isCheckout } from "./node/distro-fetch.ts";
export type { DistroIndex, DistroIndexEntry } from "./node/distro-fetch.ts";
export { tailscaleArgs } from "@wasys-dev/unkernel/node/internals";
export { serveWasiPrograms } from "@wasys-dev/unkernel/node/internals";
export {
	FileBase,
	FileDisk as BlockFileDisk,
	openDisk as openBlockDisk,
	openDistroDisk as openNodeDistroDisk,
	readAt,
} from "./node/disk.ts";

export const RELEASE_REPO = "wasys-dev/distro";

export interface FetchDistroProgress {
	stage: "index" | "download" | "verify" | "done";
	name: string;
	file?: string;
	url?: string;
	path?: string;
	loaded?: number;
	total?: number;
	cached?: boolean;
}

export class DistroFetchError extends Error {
	readonly offline: boolean;
	constructor(message: string, opts?: { offline?: boolean; cause?: unknown }) {
		super(message, opts?.cause === undefined ? undefined : { cause: opts.cause });
		this.name = "DistroFetchError";
		this.offline = !!opts?.offline;
	}
}

export function defaultCacheDir(): string {
	if (process.env.WASYS_CACHE_DIR) return process.env.WASYS_CACHE_DIR;
	const xdg = process.env.XDG_CACHE_HOME;
	if (xdg) return path.join(xdg, "wasys");
	return path.join(os.homedir(), ".cache", "wasys");
}

export async function createImageFromKwsparse(
	filePath: string,
	bytes: Uint8Array | ArrayBuffer,
): Promise<{ size: number; blocks: number }> {
	const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	const unpacked = await gunzipIfNeeded(raw);
	const img = decodeKwsparse(unpacked);
	const fh = await fsp.open(filePath, "wx");
	try {
		await fh.truncate(img.size);
		for (let i = 0; i < img.indices.length; i++) {
			const blk = img.block(i);
			await fh.write(blk, 0, blk.byteLength, img.indices[i]! * img.blockSize);
		}
		return { size: img.size, blocks: img.indices.length };
	} finally {
		await fh.close();
	}
}

export interface FetchDistroOptions {
	/** Target rootfs architecture (default: `"x86_64"`). */
	arch?: DistroArch | string;
	cacheDir?: string;
	/** Optional OCI/EROFS registry base URL (e.g. unoci-compatible endpoint). */
	baseUrl?: string;
	/** Release directory URL holding `distros.json` and distro images. */
	releaseUrl?: string;
	local?: boolean;
	onProgress?: (p: FetchDistroProgress) => void;
	signal?: AbortSignal;
}

export async function fetchDistro(name: string, opts: FetchDistroOptions = {}): Promise<DistroImage> {
	const arch = normalizeDistroArch(opts.arch);
	if (name.startsWith("http://") || name.startsWith("https://")) {
		return { name: name.split("/").pop() || "distro", arch, path: name };
	}
	if (opts.releaseUrl || process.env.WASYS_RELEASE_URL || process.env.UNKERNEL_RELEASE_URL) {
		const pkgRoot = fileURLToPath(new URL("..", import.meta.url));
		const resolved = await fetchDistroFrom(pkgRoot, name, { ...opts, arch });
		return { name, arch, path: resolved };
	}
	if (opts.baseUrl) {
		const trimmed = opts.baseUrl.replace(/\/+$/, "");
		return { name, arch, path: `${trimmed}/${name}-${arch}.erofs` };
	}
	const cacheDir = opts.cacheDir ?? defaultCacheDir();
	await fsp.mkdir(cacheDir, { recursive: true });
	const archCandidate = path.join(cacheDir, `${name}-${arch}.erofs`);
	if (fs.existsSync(archCandidate)) {
		return { name, arch, path: archCandidate };
	}
	if (arch === "x86_64") {
		const legacyCandidate = path.join(cacheDir, `${name}.erofs`);
		if (fs.existsSync(legacyCandidate)) {
			return { name, arch, path: legacyCandidate };
		}
	}
	throw new DistroFetchError(
		`Distro image '${name}' (${arch}) not found in cache (${archCandidate}). Pass a local disk path or URL.`,
		{ offline: false },
	);
}

const defaultNodePlatform: Platform = {
	name: "node",
	defaultMemoryMiB: () => 256,
	readFile: async (src: URL | string) => {
		const p = src instanceof URL ? (src.protocol === "file:" ? fileURLToPath(src) : null) : src;
		if (!p || p.startsWith("http://") || p.startsWith("https://")) return undefined;
		return new Uint8Array(await fsp.readFile(p));
	},
	openDisk: (src: string, o?: { readOnly?: boolean }) => openDisk(src, o),
	createNetBackend: () => directBackend(),
	tailscale: () => import("@wasys-dev/unkernel/tailscale"),
};

export function loadKernelModule(src: KernelSource, opts: LoadOptions = {}): Promise<WebAssembly.Module> {
	return coreLoadKernelModule(src, { readFile: defaultNodePlatform.readFile, ...opts });
}

export function loadBytes(src: BytesSource, opts: LoadOptions = {}): Promise<Uint8Array> {
	return coreLoadBytes(src, { readFile: defaultNodePlatform.readFile, ...opts });
}

const nodeAssetResolverFactory = (assetOpts?: Parameters<typeof createNodeAssetResolver>[0]) => {
	const readFn = defaultNodePlatform.readFile;
	return createNodeAssetResolver({
		readFile: readFn ? async (src) => readFn(src) : undefined,
		...assetOpts,
	});
};

const bootWasysNode = (platform: Platform, opts: CreateKernelOptions & WorkerOption = {}): Promise<KernelInstance | WorkerKernel> => {
	if (opts.worker) {
		opts.onProgress?.({ stage: "worker", jspi: true });
		const transport = createInProcessWorkerTransport(
			(innerOpts) =>
				createKernelOn(platform, {
					...innerOpts,
					runtime: opts.runtime,
					onProgress: opts.onProgress,
					net: opts.net,
					disks: opts.disks,
					initcpio: opts.initcpio,
					initrd: opts.initrd,
					mounts: opts.mounts,
					commands: opts.commands,
					log: opts.log,
					netTunnel: opts.netTunnel,
					onDiskError: opts.onDiskError,
					onTailscale: opts.onTailscale,
				}),
			{ mountsHandledAtBoot: true },
		);
		return createWorkerKernel(transport, opts);
	}
	return createKernelOn(platform, opts);
};

ensureWasysBackendRegistered(bootWasysNode, defaultNodePlatform, nodeAssetResolverFactory);

export function createKernel(opts: CreateKernelOptions & { worker: true }): Promise<WorkerKernel>;
export function createKernel(opts?: CreateKernelOptions & { worker?: false }): Promise<KernelInstance>;
export function createKernel(opts?: CreateKernelOptions & WorkerOption): Promise<KernelInstance | WorkerKernel>;
export function createKernel(opts: CreateKernelOptions & WorkerOption = {}): Promise<KernelInstance | WorkerKernel> {
	return createKernelWithBackend(defaultNodePlatform, opts, bootWasysNode, nodeAssetResolverFactory);
}

export { nodeDevices } from "./node/devices.ts";
export { nodeDistroSpec, nodePlatform, nodeReadFile, type NodePlatform } from "./node/platform.ts";
export { spawnNodeWorker } from "./node/worker.ts";
export { spawnNodeCpu } from "./node/cpu.ts";
export const bundledKernelUrl = new URL("./wasys-kernel.wasm", import.meta.url);
