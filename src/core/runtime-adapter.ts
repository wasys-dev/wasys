import { F_RO, type BlockDevice as UnkernelBlockDevice, type DiskBase as UnkernelDiskBase } from "./block.ts";
import { policyBackend, startTailscale, type NetPolicy, type NetTunnel, type SerialHost, type SerialUp } from "@wasys-dev/unkernel/core/internals";
import type { TailscaleClient, TailscaleSpec, tailscaleFromSpec } from "@wasys-dev/unkernel/tailscale";
import type { CodeArenaBridge, DisplayHost, GpuHost, InputHost, SoundHost, SoundInHost } from "./devices.ts";
import { adaptPosixFsToHostFs, type MountManager } from "./fs.ts";
import { NetStack, type NetBackend } from "./net.ts";
import { wispBackend } from "./net-wisp.ts";
import type { Fs as PosixFs } from "./posix-fs.ts";
import type { BlockDevice, CreateKernelOptions, DiskSpec, ExitResult, FileStat, HostFs, HostFsReadHandle } from "./types.ts";
import type { RuntimeVsockDevice, VsockHost } from "./vsock.ts";

export interface KernelFSAdapterHandle {
	readonly path: string;
	readonly readHandle?: HostFsReadHandle;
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
	release?(node?: string, handle?: KernelFSAdapterHandle): Promise<void>;
	closeAllHandles?(): Promise<void>;
	opendir?(node: string): Promise<KernelFSAdapterHandle>;
	readdir?(node: string): Promise<KernelFSDirectoryEntry[]>;
	releasedir?(): Promise<void>;
	statfs?(): Promise<{ blocks: bigint; bfree: bigint; bavail: bigint; files: bigint; ffree: bigint; bsize: number; namelen: number; frsize: number }>;
}

export interface RuntimeBlockDeviceStorage {
	readonly capacity: number;
	readonly serial?: string;
	read(offset: number, target: Uint8Array): Promise<number> | number;
	write?(offset: number, data: Uint8Array): Promise<number> | number;
	flush?(): Promise<void> | void;
	close?(): Promise<void> | void;
}

export interface BlockIoStatsUpdate {
	reads?: number;
	writes?: number;
	bytesRead?: number;
	bytesWritten?: number;
}

const BLOCK_STORAGE_SYMBOL = Symbol.for("wasys.runtimeBlockDeviceStorage");

const POSIX_ERRNO_MAP: Record<string, number> = {
	EPERM: 1,
	ENOENT: 2,
	EIO: 5,
	EACCES: 13,
	EEXIST: 17,
	ENOTDIR: 20,
	EISDIR: 21,
	EINVAL: 22,
	ENOSPC: 28,
	EROFS: 30,
	ENOTEMPTY: 39,
	ENOSYS: 38,
	EBADF: 9,
	EXDEV: 18,
	ENAMETOOLONG: 36,
	EOPNOTSUPP: 95,
};

function makeFsError(code: string, message: string): Error & { code: string; errno: number } {
	const err = new Error(message) as Error & { code: string; errno: number };
	err.code = code;
	err.errno = POSIX_ERRNO_MAP[code] ?? 5;
	return err;
}

function makeReadOnlyFsError(): Error & { code: string; errno: number } {
	return makeFsError("EROFS", "Read-only filesystem");
}

function normalizeFsError(err: unknown): never {
	if (err && typeof err === "object") {
		const e = err as { code?: unknown; errno?: unknown };
		if (typeof e.code === "string" && typeof e.errno !== "number") {
			e.errno = POSIX_ERRNO_MAP[e.code] ?? 5;
		}
	}
	throw err;
}

const has = (rec: Record<string | symbol, unknown>, key: string): boolean => rec[key] !== undefined && rec[key] !== null;
/** Looks like an upstream unkernel `BlockDevice` (views read + a marker no `DiskBase` has). */
function looksLikeUnkernelBlockDevice(rec: Record<string | symbol, unknown>): boolean {
	return (
		typeof rec.read === "function" &&
		(typeof rec.write === "function" ||
			has(rec, "flags") ||
			has(rec, "persistent") ||
			has(rec, "flushSeq") ||
			has(rec, "whenFlushed") ||
			has(rec, "discard") ||
			has(rec, "writeZeroes") ||
			has(rec, "snapshotState") ||
			has(rec, "snapshotSeal"))
	);
}

// Memory specs can cross the worker boundary as plain data. Make a private
// copy here so both direct and worker boots own the same writable snapshot.
function memoryStorage(
	spec: Extract<DiskSpec, { kind: "memory" }>,
	onStats?: (delta: BlockIoStatsUpdate) => void,
): RuntimeBlockDeviceStorage {
	const { data, sizeBytes: capacity = data?.byteLength ?? 1024 * 1024 } = spec;
	if (data !== undefined && !(data instanceof Uint8Array)) throw new TypeError("Expected Uint8Array memory disk data");
	if (!Number.isSafeInteger(capacity) || capacity < 0 || capacity % 512 !== 0) {
		throw new RangeError("Memory disk capacity must be a nonnegative safe integer multiple of 512");
	}
	if (data && data.byteLength > capacity) throw new RangeError("Memory disk image exceeds capacity");
	let bytes: Uint8Array | undefined = new Uint8Array(capacity);
	if (data) bytes.set(data);
	function range(offset: number, length: number) {
		if (!bytes) throw new Error("Memory disk is closed");
		if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("Invalid memory disk offset");
		return bytes.subarray(offset, offset + length);
	}
	const storage: RuntimeBlockDeviceStorage & { [BLOCK_STORAGE_SYMBOL]: true } = {
		[BLOCK_STORAGE_SYMBOL]: true,
		capacity,
		read(offset, target) {
			const slice = range(offset, target.byteLength);
			target.set(slice);
			if (slice.length) onStats?.({ reads: 1, bytesRead: slice.length });
			return slice.length;
		},
		close() { bytes = undefined; },
	};
	if (!spec.readOnly) {
		storage.write = (offset, source) => {
			const slice = range(offset, source.byteLength);
			slice.set(source.subarray(0, slice.length));
			if (slice.length) onStats?.({ writes: 1, bytesWritten: slice.length });
			return slice.length;
		};
	}
	return storage;
}

/**
 * Adapts a `wasys` `BlockDevice`, an unkernel-shaped `BlockDevice` or
 * `DiskBase` (`read(offset, [buf])` / `read(off, len)`), or an
 * already-compatible `@wasys-dev/kernel` `BlockDeviceStorage` to
 * `RuntimeBlockDeviceStorage`.
 */
export function adaptDiskToBlockDeviceStorage(
	disk: unknown,
	onStats?: (delta: BlockIoStatsUpdate) => void,
): RuntimeBlockDeviceStorage {
	if (!disk || typeof disk !== "object") {
		throw new TypeError("Invalid block device passed to runtime-adapter");
	}
	const rec = disk as Record<string | symbol, unknown>;
	if (rec[BLOCK_STORAGE_SYMBOL] === true) {
		return disk as RuntimeBlockDeviceStorage;
	}
	if (rec.kind === "memory" && typeof rec.read !== "function") {
		return memoryStorage(disk as Extract<DiskSpec, { kind: "memory" }>, onStats);
	}
	// unkernel `BlockDevice`: { size, read(off, views), write?(off, views), flags, readOnly }
	if (typeof rec.sizeBytes !== "number" && typeof rec.size === "number" && looksLikeUnkernelBlockDevice(rec)) {
		const dev = disk as UnkernelBlockDevice;
		const readOnly = !!dev.readOnly || ((dev.flags ?? 0) & F_RO) !== 0;
		const storage: RuntimeBlockDeviceStorage & { [BLOCK_STORAGE_SYMBOL]?: boolean } = {
			[BLOCK_STORAGE_SYMBOL]: true,
			capacity: dev.size,
			async read(offset: number, target: Uint8Array): Promise<number> {
				const len = Math.min(target.byteLength, Math.max(0, dev.size - offset));
				if (len <= 0) return 0;
				const slice = len === target.byteLength ? target : target.subarray(0, len);
				await dev.read(offset, [slice]);
				onStats?.({ reads: 1, bytesRead: len });
				return len;
			},
			flush: dev.flush ? async () => void (await dev.flush!()) : undefined,
			close: undefined,
		};
		if (!readOnly && dev.write) {
			const writeFn = dev.write.bind(dev);
			storage.write = async (offset: number, data: Uint8Array): Promise<number> => {
				await writeFn(offset, [data]);
				onStats?.({ writes: 1, bytesWritten: data.byteLength });
				return data.byteLength;
			};
		}
		return storage;
	}
	// unkernel `DiskBase`: { size, read(off, len) } (e.g. a consumer's chunked image base)
	if (typeof rec.sizeBytes !== "number" && typeof rec.size === "number" && typeof rec.read === "function") {
		const base = disk as UnkernelDiskBase;
		const storage: RuntimeBlockDeviceStorage & { [BLOCK_STORAGE_SYMBOL]?: boolean } = {
			[BLOCK_STORAGE_SYMBOL]: true,
			capacity: base.size,
			async read(offset: number, target: Uint8Array): Promise<number> {
				const len = Math.min(target.byteLength, Math.max(0, base.size - offset));
				if (len <= 0) return 0;
				const data = await base.read(offset, len);
				const copied = Math.min(len, data.byteLength);
				target.set(data.subarray(0, copied));
				onStats?.({ reads: 1, bytesRead: copied });
				return copied;
			},
			flush: undefined,
			close: undefined,
		};
		return storage;
	}
	// `wasys` BlockDevice: { sectorSize, sizeBytes, read(offset, length), write?(offset, data) }
	if (typeof rec.sizeBytes === "number" && typeof rec.read === "function") {
		const dev = disk as BlockDevice;
		const storage: RuntimeBlockDeviceStorage & { [BLOCK_STORAGE_SYMBOL]?: boolean } = {
			[BLOCK_STORAGE_SYMBOL]: true,
			capacity: dev.sizeBytes,
			async read(offset: number, target: Uint8Array): Promise<number> {
				const len = Math.min(target.byteLength, Math.max(0, dev.sizeBytes - offset));
				if (len <= 0) return 0;
				const data = await dev.read(offset, len);
				const copied = Math.min(len, data.byteLength);
				target.set(data.subarray(0, copied));
				onStats?.({ reads: 1, bytesRead: copied });
				return copied;
			},
			flush: dev.flush ? () => dev.flush!() : undefined,
			close: dev.close ? () => dev.close!() : undefined,
		};
		if (!dev.readOnly && dev.write) {
			const writeFn = dev.write.bind(dev);
			storage.write = async (offset: number, data: Uint8Array): Promise<number> => {
				await writeFn(offset, data);
				onStats?.({ writes: 1, bytesWritten: data.byteLength });
				return data.byteLength;
			};
		}
		return storage;
	}
	// `unkernel` Disk: { capacity, read(offset, bufs: Uint8Array[]), write?(offset, bufs: Uint8Array[]), flush?() }
	if (typeof rec.capacity === "number" && typeof rec.read === "function") {
		const capacity = rec.capacity;
		const uDisk = disk as {
			capacity: number;
			readOnly?: boolean;
			read(offset: number, bufs: Uint8Array[]): Promise<void> | void;
			write?(offset: number, bufs: Uint8Array[]): Promise<void> | void;
			flush?(): Promise<void> | void;
			close?(): Promise<void> | void;
		};
		const storage: RuntimeBlockDeviceStorage & { [BLOCK_STORAGE_SYMBOL]?: boolean } = {
			[BLOCK_STORAGE_SYMBOL]: true,
			capacity,
			async read(offset: number, target: Uint8Array): Promise<number> {
				const len = Math.min(target.byteLength, Math.max(0, capacity - offset));
				if (len <= 0) return 0;
				const slice = len === target.byteLength ? target : target.subarray(0, len);
				await uDisk.read(offset, [slice]);
				onStats?.({ reads: 1, bytesRead: len });
				return len;
			},
			flush: uDisk.flush ? () => uDisk.flush!() : undefined,
			close: uDisk.close ? () => uDisk.close!() : undefined,
		};
		if (!uDisk.readOnly && uDisk.write) {
			const writeFn = uDisk.write.bind(uDisk);
			storage.write = async (offset: number, data: Uint8Array): Promise<number> => {
				await writeFn(offset, [data]);
				onStats?.({ writes: 1, bytesWritten: data.byteLength });
				return data.byteLength;
			};
		}
		return storage;
	}
	return disk as RuntimeBlockDeviceStorage;
}

function joinChildPath(parent: string, name: string): string {
	const clean = name.replace(/^\/+|\/+$/g, "");
	if (!clean || clean === ".") return parent || "/";
	return parent === "/" ? `/${clean}` : `${parent.replace(/\/+$/, "")}/${clean}`;
}

/**
 * Adapts a `wasys` `HostFs` (such as `MemFs` or `nodeFs`) to `@wasys-dev/kernel`'s
 * `virtio-fs` `FS<string, handle>` contract.
 */
export function adaptHostFsToKernelFS(hostFs: HostFs, readOnly = false): KernelFSContract {
	const liveReadHandles = new Set<HostFsReadHandle>();
	const getattr = async (node: string): Promise<KernelFSAttributes> => {
		try {
			const st = await hostFs.stat(node);
			const rawPerm = typeof st.mode === "number" ? st.mode & 0o777 : 0;
			const defaultPerm = st.type === "dir" ? 0o755 : st.type === "symlink" ? 0o777 : 0o644;
			const basePerm = rawPerm > 0 ? rawPerm : defaultPerm;
			const perm = readOnly && st.type !== "symlink" ? basePerm & ~0o222 : basePerm;
			const mode =
				st.type === "dir"
					? 0o040000 | perm
					: st.type === "symlink"
						? 0o120000 | perm
						: 0o100000 | perm;
			const mtimeMs = st.mtimeMs ?? Date.now();
			return {
				mode,
				size: BigInt(st.size ?? 0),
				mtime: { seconds: BigInt(Math.floor(mtimeMs / 1000)), nanoseconds: (mtimeMs % 1000) * 1_000_000 },
			};
		} catch (e) {
			return normalizeFsError(e);
		}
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
			const st = await hostFs.stat(node);
			if (st.type === "file" && hostFs.openRead) {
				const readHandle = await hostFs.openRead(node);
				liveReadHandles.add(readHandle);
				return { path: node, readHandle };
			}
			return { path: node };
		},
		async read(node: string, handle: KernelFSAdapterHandle, offset: bigint, length: number): Promise<Uint8Array> {
			const start = Math.max(0, Number(offset));
			const len = Math.max(0, length);
			if (len === 0) return new Uint8Array(0);
			if (handle?.readHandle) {
				return await handle.readHandle.read(start, len);
			}
			if (hostFs.readRange) {
				return await hostFs.readRange(node, start, len);
			}
			const data = await hostFs.readFile(node);
			const clampedStart = Math.min(data.byteLength, start);
			const end = Math.max(clampedStart, Math.min(data.byteLength, clampedStart + len));
			return new Uint8Array(data.subarray(clampedStart, end));
		},
		async release(_node?: string, handle?: KernelFSAdapterHandle): Promise<void> {
			if (handle?.readHandle) {
				liveReadHandles.delete(handle.readHandle);
				await handle.readHandle.close();
			}
		},
		async closeAllHandles(): Promise<void> {
			if (liveReadHandles.size === 0) return;
			const pending = [...liveReadHandles];
			liveReadHandles.clear();
			await Promise.allSettled(pending.map((h) => Promise.resolve(h.close())));
		},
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
			const child = joinChildPath(parent, name);
			// POSIX rmdir semantics: only an *empty* directory may be removed this way.
			const st = await hostFs.stat(child);
			if (st.type === "file" || st.type === "symlink") {
				throw Object.assign(new Error(`ENOTDIR: '${child}' is not a directory`), { code: "ENOTDIR" });
			}
			if (hostFs.readdir) {
				const entries = await hostFs.readdir(child);
				if (entries.length > 0) {
					throw Object.assign(new Error(`ENOTEMPTY: '${child}'`), { code: "ENOTEMPTY" });
				}
			}
			await hostFs.unlink(child);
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
			if (!hostFs.writeFile && !hostFs.writeRange) throw makeReadOnlyFsError();
			const off = Math.max(0, Number(offset));
			if (hostFs.writeRange) {
				return await hostFs.writeRange(node, off, data);
			}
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
	base.statfs = async () => ({
		blocks: 1048576n,
		bfree: 524288n,
		bavail: 524288n,
		files: 100000n,
		ffree: 50000n,
		bsize: 4096,
		namelen: 255,
		frsize: 4096,
	});

	return base;
}

export const adaptFsToKernelFS = adaptHostFsToKernelFS;

export interface VirtioFsNode {
	path: string;
}

export interface VirtioFSStat {
	blocks: bigint;
	blocksFree: bigint;
	blocksAvailable: bigint;
	files: bigint;
	filesFree: bigint;
	blockSize: number;
	fragmentSize: number;
	nameLength: number;
}

export interface VirtioFSContract {
	readonly root: VirtioFsNode;
	lookup(parent: VirtioFsNode, name: string): Promise<VirtioFsNode | undefined>;
	getattr(node: VirtioFsNode, handle?: KernelFSAdapterHandle): Promise<KernelFSAttributes>;
	setattr?(node: VirtioFsNode, attrs: { size?: bigint }, handle?: KernelFSAdapterHandle): Promise<KernelFSAttributes>;
	mkdir?(parent: VirtioFsNode, name: string): Promise<VirtioFsNode>;
	unlink?(parent: VirtioFsNode, name: string): Promise<void>;
	rmdir?(parent: VirtioFsNode, name: string): Promise<void>;
	rename?(oldParent: VirtioFsNode, oldName: string, newParent: VirtioFsNode, newName: string): Promise<void>;
	open?(node: VirtioFsNode): Promise<KernelFSAdapterHandle>;
	create?(parent: VirtioFsNode, name: string): Promise<{ node: VirtioFsNode; handle: KernelFSAdapterHandle }>;
	read?(node: VirtioFsNode, handle: KernelFSAdapterHandle, offset: bigint, length: number): Promise<Uint8Array>;
	write?(node: VirtioFsNode, handle: KernelFSAdapterHandle, offset: bigint, data: Uint8Array): Promise<number>;
	flush?(): Promise<void>;
	fsync?(): Promise<void>;
	release?(node?: VirtioFsNode, handle?: KernelFSAdapterHandle): Promise<void>;
	closeAllHandles?(): Promise<void>;
	opendir?(node: VirtioFsNode): Promise<KernelFSAdapterHandle>;
	readdir?(node: VirtioFsNode): Promise<Array<{ name: string; node: VirtioFsNode; type?: "file" | "directory" | "symlink" }>>;
	releasedir?(): Promise<void>;
	readlink?(node: VirtioFsNode): Promise<string>;
	symlink?(parent: VirtioFsNode, name: string, target: string): Promise<VirtioFsNode>;
	statfs?(): Promise<VirtioFSStat>;
}

/**
 * Adapts a `wasys` `HostFs` to `@wasys-dev/kernel`'s `virtio-fs` `FS<VirtioFsNode, handle>`
 * contract with interned object nodes (valid `WeakMap` keys for inode tracking) and
 * `FSError` mapping.
 */
export function adaptHostFsToVirtioFS(
	hostFs: HostFs,
	readOnly = false,
	FSErrorCtor?: new (code: string, message?: string) => Error & { errno: number },
): VirtioFSContract {
	const nodes = new Map<string, VirtioFsNode>();
	const intern = (p: string): VirtioFsNode => {
		const norm = p === "" ? "/" : p;
		let node = nodes.get(norm);
		if (!node) {
			node = { path: norm };
			nodes.set(norm, node);
		}
		return node;
	};
	const toVirtioErr = (err: unknown): never => {
		if (err && typeof err === "object") {
			const e = err as { code?: unknown; message?: unknown };
			if (typeof e.code === "string" && e.code in POSIX_ERRNO_MAP) {
				if (FSErrorCtor) {
					throw new FSErrorCtor(e.code, typeof e.message === "string" ? e.message : e.code);
				}
				throw makeFsError(e.code, typeof e.message === "string" ? e.message : e.code);
			}
		}
		return normalizeFsError(err);
	};
	const strFs = adaptHostFsToKernelFS(hostFs, readOnly);
	const fs: VirtioFSContract = {
		root: intern("/"),
		async lookup(parent, name) {
			const childPath = await strFs.lookup(parent.path, name);
			return childPath === undefined ? undefined : intern(childPath);
		},
		async getattr(node) {
			try {
				return await strFs.getattr(node.path);
			} catch (e) {
				return toVirtioErr(e);
			}
		},
		async open(node) {
			try {
				return await strFs.open!(node.path);
			} catch (e) {
				return toVirtioErr(e);
			}
		},
		async read(node, handle, offset, length) {
			try {
				return await strFs.read!(node.path, handle, offset, length);
			} catch (e) {
				return toVirtioErr(e);
			}
		},
		async release(node?: VirtioFsNode, handle?: KernelFSAdapterHandle) {
			if (strFs.release) {
				await strFs.release(node?.path, handle);
			}
		},
		async closeAllHandles() {
			if (strFs.closeAllHandles) {
				await strFs.closeAllHandles();
			}
		},
		async opendir(node) {
			try {
				return await strFs.opendir!(node.path);
			} catch (e) {
				return toVirtioErr(e);
			}
		},
		async readdir(node) {
			try {
				const entries = await strFs.readdir!(node.path);
				return entries.map((e) => ({ name: e.name, node: intern(e.node), type: e.type }));
			} catch (e) {
				return toVirtioErr(e);
			}
		},
		async releasedir() {},
		async readlink(node) {
			if (!hostFs.readlink) throw makeFsError("EINVAL", `EINVAL: ${node.path}`);
			try {
				return await hostFs.readlink(node.path);
			} catch (e) {
				return toVirtioErr(e);
			}
		},
		async statfs() {
			return {
				blocks: 1048576n,
				blocksFree: 524288n,
				blocksAvailable: 524288n,
				files: 100000n,
				filesFree: 50000n,
				blockSize: 4096,
				fragmentSize: 4096,
				nameLength: 255,
			};
		},
	};
	{
		fs.setattr = async (node, attrs) => {
			try {
				if (!strFs.setattr) throw makeReadOnlyFsError();
				return await strFs.setattr(node.path, attrs);
			} catch (e) {
				return toVirtioErr(e);
			}
		};
		fs.mkdir = async (parent, name) => {
			try {
				if (!strFs.mkdir) throw makeReadOnlyFsError();
				const created = await strFs.mkdir(parent.path, name);
				return intern(created);
			} catch (e) {
				return toVirtioErr(e);
			}
		};
		fs.symlink = async (parent, name, target) => {
			if (readOnly) throw makeReadOnlyFsError();
			if (!hostFs.symlink) throw makeFsError("EOPNOTSUPP", `EOPNOTSUPP: ${parent.path}`);
			try {
				const child = joinChildPath(parent.path, name);
				await hostFs.symlink(target, child);
				return intern(child);
			} catch (e) {
				return toVirtioErr(e);
			}
		};
		fs.unlink = async (parent, name) => {
			try {
				if (!strFs.unlink) throw makeReadOnlyFsError();
				const removed = joinChildPath(parent.path, name);
				await strFs.unlink(parent.path, name);
				nodes.delete(removed);
				// Descendant nodes of a removed directory are gone too.
				for (const p of [...nodes.keys()]) {
					if (p.startsWith(removed + "/")) nodes.delete(p);
				}
			} catch (e) {
				return toVirtioErr(e);
			}
		};
		fs.rmdir = async (parent, name) => {
			try {
				if (!strFs.rmdir) throw makeReadOnlyFsError();
				await strFs.rmdir(parent.path, name);
				nodes.delete(joinChildPath(parent.path, name));
			} catch (e) {
				return toVirtioErr(e);
			}
		};
		fs.rename = async (oldParent, oldName, newParent, newName) => {
			try {
				if (!strFs.rename) throw makeReadOnlyFsError();
				await strFs.rename(oldParent.path, oldName, newParent.path, newName);
				const oldPath = joinChildPath(oldParent.path, oldName);
				const newPath = joinChildPath(newParent.path, newName);
				// A rename may overwrite a target: evict the stale interned nodes at
				// (and under) the target path before remapping the source subtree.
				if (nodes.has(newPath)) {
					nodes.delete(newPath);
					for (const p of [...nodes.keys()]) {
						if (p.startsWith(newPath + "/")) nodes.delete(p);
					}
				}
				// Keep node identities (WeakMap inode keys) stable across the rename and
				// repath every interned descendant of a renamed directory.
				const prev = nodes.get(oldPath);
				nodes.delete(oldPath);
				if (prev) {
					prev.path = newPath;
					nodes.set(newPath, prev);
				}
				for (const [p, n] of [...nodes]) {
					if (p.startsWith(oldPath + "/")) {
						nodes.delete(p);
						n.path = newPath + p.slice(oldPath.length);
						nodes.set(n.path, n);
					}
				}
			} catch (e) {
				return toVirtioErr(e);
			}
		};
		fs.create = async (parent, name) => {
			try {
				if (!strFs.create) throw makeReadOnlyFsError();
				const res = await strFs.create(parent.path, name);
				return { node: intern(res.node), handle: res.handle };
			} catch (e) {
				return toVirtioErr(e);
			}
		};
		fs.write = async (node, handle, offset, data) => {
			try {
				if (!strFs.write) throw makeReadOnlyFsError();
				return await strFs.write(node.path, handle, offset, data);
			} catch (e) {
				return toVirtioErr(e);
			}
		};
		fs.flush = async () => {};
		fs.fsync = async () => {};
	}
	return fs;
}

export interface RuntimeConsoleDevice {
	resize?(columns: number, rows: number): void;
	plugin?: unknown;
}

export interface RuntimeMachine {
	readonly memory: WebAssembly.Memory;
	readonly bootConsole: ReadableStream<Uint8Array>;
	readonly closed: Promise<void>;
	readonly sharedMemory?: boolean;
	readonly exports?: WebAssembly.Exports;
	readonly irqAddr?: number;
	close(): void;
}

export interface BootMachineLikeOptions {
	kernelImage?: { bytes: Uint8Array; module: WebAssembly.Module };
	cpus: number;
	/** Optional guest RAM cap in MiB for runtimes that support capping FDT /memory. */
	memoryMiB?: number;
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
	fileSystemDevice?(fs: HostFs, opts?: { tag?: string; mountPath?: string; readOnly?: boolean; cache?: boolean }): unknown;
	FSError?: new (code: string, message?: string) => Error & { errno: number };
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
	readonly tailscale?: TailscaleClient;
	readonly hasVsock?: boolean;
	write(bytes: Uint8Array): void;
	resize(cols: number, rows: number): void;
	registerDynamicMount?(slot: string, fs: HostFs | PosixFs, readOnly: boolean): void;
	unregisterDynamicMount?(slot: string): void;
	sendBluetooth?(msg: unknown): void;
	close(): void;
}

export class DynamicMountRouterFs implements HostFs {
	private readonly slots = new Map<string, { fs: HostFs; readOnly: boolean }>();

	register(slot: string, fs: HostFs | PosixFs, readOnly: boolean): void {
		const isPosix =
			typeof (fs as unknown as { getattr?: unknown; open?: unknown }).getattr === "function" &&
			typeof (fs as unknown as { open?: unknown }).open === "function";
		const hostFs: HostFs = isPosix ? adaptPosixFsToHostFs(fs as PosixFs) : (fs as HostFs);
		this.slots.set(slot, { fs: hostFs, readOnly });
	}

	unregister(slot: string): void {
		this.slots.delete(slot);
	}

	private resolveSlot(p: string): { entry?: { fs: HostFs; readOnly: boolean }; rel: string; isRoot: boolean } {
		const stack: string[] = [];
		for (const seg of p.split("/")) {
			if (!seg || seg === ".") continue;
			if (seg === "..") {
				stack.pop();
				continue;
			}
			stack.push(seg);
		}
		if (stack.length === 0) return { rel: "/", isRoot: true };
		const slot = stack[0]!;
		const rel = stack.length === 1 ? "/" : `/${stack.slice(1).join("/")}`;
		return { entry: this.slots.get(slot), rel, isRoot: false };
	}

	private requireSlot(p: string): { fs: HostFs; readOnly: boolean; rel: string } {
		const { entry, rel } = this.resolveSlot(p);
		if (!entry) throw makeFsError("ENOENT", `No such dynamic mount: ${p}`);
		return { fs: entry.fs, readOnly: entry.readOnly, rel };
	}

	async stat(p: string): Promise<FileStat> {
		const { entry, rel, isRoot } = this.resolveSlot(p);
		if (isRoot) return { type: "dir", size: 0, mode: 0o40755, mtimeMs: 0 };
		if (!entry) throw makeFsError("ENOENT", `No such file or directory: ${p}`);
		return entry.fs.stat(rel);
	}

	async readdir(p: string): Promise<string[]> {
		const { entry, rel, isRoot } = this.resolveSlot(p);
		if (isRoot) return [...this.slots.keys()];
		if (!entry) throw makeFsError("ENOENT", `No such directory: ${p}`);
		return entry.fs.readdir(rel);
	}

	async readFile(p: string): Promise<Uint8Array> {
		const { fs, rel } = this.requireSlot(p);
		return fs.readFile(rel);
	}

	async readRange(p: string, offset: number, length: number): Promise<Uint8Array> {
		const { fs, rel } = this.requireSlot(p);
		if (fs.readRange) return fs.readRange(rel, offset, length);
		const data = await fs.readFile(rel);
		const start = Math.max(0, Math.min(data.byteLength, offset));
		const end = Math.max(start, Math.min(data.byteLength, start + Math.max(0, length)));
		return new Uint8Array(data.subarray(start, end));
	}

	async openRead(p: string): Promise<HostFsReadHandle> {
		const { fs, rel } = this.requireSlot(p);
		if (fs.openRead) return fs.openRead(rel);
		return {
			read: async (offset: number, length: number) => {
				if (fs.readRange) return fs.readRange(rel, offset, length);
				const data = await fs.readFile(rel);
				const start = Math.max(0, Math.min(data.byteLength, offset));
				const end = Math.max(start, Math.min(data.byteLength, start + Math.max(0, length)));
				return new Uint8Array(data.subarray(start, end));
			},
			close() {},
		};
	}

	async writeFile(p: string, data: Uint8Array): Promise<void> {
		const { fs, readOnly, rel } = this.requireSlot(p);
		if (readOnly) throw makeReadOnlyFsError();
		return fs.writeFile(rel, data);
	}

	async writeRange(p: string, offset: number, data: Uint8Array): Promise<number> {
		const { fs, readOnly, rel } = this.requireSlot(p);
		if (readOnly) throw makeReadOnlyFsError();
		if (fs.writeRange) return fs.writeRange(rel, offset, data);
		const off = Math.max(0, Math.floor(offset));
		let prev: Uint8Array;
		try {
			prev = await fs.readFile(rel);
		} catch {
			prev = new Uint8Array(0);
		}
		const nextLen = Math.max(prev.byteLength, off + data.byteLength);
		const next = new Uint8Array(nextLen);
		next.set(prev);
		next.set(data, off);
		await fs.writeFile(rel, next);
		return data.byteLength;
	}

	async mkdir(p: string, opts?: { recursive?: boolean }): Promise<void> {
		const { fs, readOnly, rel } = this.requireSlot(p);
		if (readOnly) throw makeReadOnlyFsError();
		return fs.mkdir(rel, opts);
	}

	async unlink(p: string): Promise<void> {
		const { fs, readOnly, rel } = this.requireSlot(p);
		if (readOnly) throw makeReadOnlyFsError();
		return fs.unlink(rel);
	}

	async rename(oldPath: string, newPath: string): Promise<void> {
		const s1 = this.resolveSlot(oldPath);
		const s2 = this.resolveSlot(newPath);
		if (!s1.entry || !s2.entry || s1.entry !== s2.entry) {
			throw makeFsError("EINVAL", "Cross-device rename not supported");
		}
		if (s1.entry.readOnly) throw makeReadOnlyFsError();
		if (!s1.entry.fs.rename) throw makeFsError("ENOSYS", "rename not supported");
		return s1.entry.fs.rename(s1.rel, s2.rel);
	}

	async symlink(target: string, linkPath: string): Promise<void> {
		const { fs, readOnly, rel } = this.requireSlot(linkPath);
		if (readOnly) throw makeReadOnlyFsError();
		if (!fs.symlink) throw makeFsError("ENOSYS", "symlink not supported");
		return fs.symlink(target, rel);
	}

	async readlink(p: string): Promise<string> {
		const { fs, rel } = this.requireSlot(p);
		if (!fs.readlink) throw makeFsError("EINVAL", "not a symlink");
		return fs.readlink(rel);
	}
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

export interface NetIoStatsUpdate {
	rxPackets?: number;
	txPackets?: number;
	rxBytes?: number;
	txBytes?: number;
}

/**
 * Serial bridge over the runtime's virtio-console devices: one extra
 * `consoleDevice(input, output)` per `vm.serial` port (hvcN in the guest).
 *
 * Guest TX arrives on the port's output stream and is delivered to the
 * attached backend as a kwserial `write`; backend RX flows back through the
 * port's input stream (acknowledged immediately: the console accepts every
 * byte, so the SerialHost's RX window never blocks). The up sink routes
 * `vm.serial.send` batches; lifecycle (`attached`/`detached`) maps to the
 * kwserial `open`/`close` sessions so backend pumps run as usual. Pure
 * byte transport: the SerialHost API and event contract are unchanged.
 */
export function wireSerialConsoleDevices(
	runtime: KernelRuntimeModule,
	host: SerialHost,
	plugins: unknown[],
	installSink: (sink: ((ops: SerialUp[]) => void) | undefined) => void,
): () => void {
	const makeDevice = runtime.consoleDevice;
	if (!makeDevice) return () => {};
	const inputs: ReadableStreamDefaultController<Uint8Array>[] = [];
	const gens: number[] = [];
	for (let port = 0; port < host.ports; port++) {
		const input = new ReadableStream<Uint8Array>({
			start(controller) {
				inputs[port] = controller;
			},
		});
		const output = new WritableStream<Uint8Array>({
			write(chunk) {
				if (chunk.byteLength > 0) host.receive({ op: "write", port, data: chunk });
			},
		});
		plugins.push(makeDevice(input, output));
	}
	installSink((ops) => {
		for (const m of ops) {
			if (m.op === "rx") {
				const controller = inputs[m.port];
				if (!controller) continue;
				try {
					controller.enqueue(m.data);
				} catch {
					// Port stream already closed: drop the chunk.
				}
				host.receive({ op: "consumed", port: m.port, n: m.data.byteLength });
			} else if (m.op === "attached") {
				if (m.on) {
					gens[m.port] = (gens[m.port] ?? 0) + 1;
					host.receive({ op: "open", port: m.port, gen: gens[m.port]! });
				} else {
					host.receive({ op: "close", port: m.port });
				}
			}
			// "levels"/"event"/"written": the virtio-console bridge holds the
			// ports open and accepts every byte, so there is nothing to mirror.
		}
	});
	host.receive({ op: "init", ports: host.ports });
	return () => {
		installSink(undefined);
		for (const controller of inputs) {
			try {
				controller.close();
			} catch {
				// Already closed.
			}
		}
	};
}

export interface RuntimeDeviceHosts {
	display?: DisplayHost;
	input?: InputHost;
	gpu?: GpuHost;
	sound?: SoundHost;
	soundIn?: SoundInHost;
	vsock?: VsockHost;
	/** The instance's serial ports (`vm.serial`); wired to per-port virtio-console devices when a runtime console factory exists. */
	serial?: SerialHost;
	/** Installs the sink the SerialHost's up batches (`vm.serial.send`) flow through; the bridge sets it at boot. */
	setSerialSink?: (sink: ((ops: SerialUp[]) => void) | undefined) => void;
	createNetBackend?: () => NetBackend;
	loadTailscale?: () => Promise<{ tailscaleFromSpec: typeof tailscaleFromSpec }>;
	onBlockStats?: (delta: BlockIoStatsUpdate) => void;
	onNetStats?: (delta: NetIoStatsUpdate) => void;
}

export async function bootWithRuntime(
	runtime: KernelRuntimeModule,
	opts: CreateKernelOptions & Pick<BootMachineLikeOptions, "kernelImage">,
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
	const closeSerialBridge = devices?.serial && devices.setSerialSink
		? wireSerialConsoleDevices(runtime, devices.serial, plugins, devices.setSerialSink)
		: undefined;
	if (runtime.entropyDevice) {
		plugins.push(runtime.entropyDevice());
	}
	const wasysMounts: string[] = [];
	const adaptedMounts: VirtioFSContract[] = [];
	const dynRouter = new DynamicMountRouterFs();
	if (runtime.fileSystemDevice) {
		for (const [mountPath, entry] of mountMgr.mounts) {
			const tag = mountPath === "/" ? "root" : mountPath.replace(/^\/+|\/+$/g, "").replace(/[^a-zA-Z0-9._-]+/g, "_") || "fs";
			const adapted = adaptHostFsToVirtioFS(entry.fs, entry.readOnly, runtime.FSError);
			adaptedMounts.push(adapted);
			plugins.push(runtime.fileSystemDevice(adapted as unknown as HostFs, { tag, mountPath, readOnly: entry.readOnly }));
			if (mountPath !== "/") {
				wasysMounts.push(`${tag}:${mountPath}:${entry.readOnly ? "ro" : "rw"}`);
			}
		}
		if (opts.vsock !== false && runtime.vsockDevice) {
			const dynAdapted = adaptHostFsToVirtioFS(dynRouter, false, runtime.FSError);
			adaptedMounts.push(dynAdapted);
			plugins.push(runtime.fileSystemDevice(dynAdapted as unknown as HostFs, { tag: "wasys_dyn", cache: false }));
		}
	}
	const diskEntries: unknown[] = [...(opts.disks ?? [])];
	if (opts.distro && typeof opts.distro === "object") {
		// wasys BlockDevice (sizeBytes/capacity) or an unkernel-shaped BlockDevice /
		// DiskBase (size + read): the distro image itself attached as a disk.
		const rec = opts.distro as Record<string, unknown>;
		if (rec.kind === "memory" || "sizeBytes" in rec || "capacity" in rec || (typeof rec.size === "number" && typeof rec.read === "function")) {
			if (!diskEntries.includes(opts.distro)) diskEntries.unshift(opts.distro);
		}
	}
	if (diskEntries.length > 0 && runtime.blockDevice) {
		for (const disk of diskEntries) {
			plugins.push(runtime.blockDevice(adaptDiskToBlockDeviceStorage(disk, devices?.onBlockStats)));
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
			onContextLost: (err?: string) => {
				devices?.gpu?.contextLost(err);
			},
			onContextRenewed: () => {
				devices?.gpu?.contextRenewed();
			},
			onDeviceError: (err?: string) => {
				devices?.gpu?.contextLost(err);
			},
		}));
	}
	if ((opts.sound || opts.soundIn) && runtime.soundDevice) {
		const soundCfg = typeof opts.sound === "object" ? opts.sound : {};
		plugins.push(runtime.soundDevice({
			...soundCfg,
			onPcm: (_fmt: unknown, pcm: Uint8Array) => {
				if (pcm) devices?.sound?.push(pcm);
			},
			onCapturePcm: (_fmt: unknown, pcm: Uint8Array) => {
				if (pcm) devices?.soundIn?.capture(pcm);
			},
			onCaptureEvent: (event: string, fmt?: { rate?: number; channels?: number; format?: "s16le" | "u8" }) => {
				const host = devices?.soundIn;
				if (!host) return;
				if (fmt) {
					if (typeof fmt.rate === "number") host.state.rate = fmt.rate;
					if (typeof fmt.channels === "number") host.state.channels = fmt.channels;
					if (fmt.format === "s16le" || fmt.format === "u8") host.state.format = fmt.format;
				}
				switch (event) {
					case "open": host.markOpen(); break;
					case "start": host.markStart(); break;
					case "stop": host.markStop(); break;
					case "close": host.close(); break;
				}
			},
		}));
	}
	let unsubInput: (() => void) | undefined;
	if ((opts.display || opts.gpu) && opts.display !== false && runtime.framebufferPlugin) {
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
	if ((opts.display || opts.gpu) && opts.display !== false && runtime.inputDevice) {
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
	if (opts.vsock !== false && runtime.vsockDevice) {
		vsockDev = runtime.vsockDevice() as RuntimeVsockDevice | undefined;
		if (vsockDev) {
			plugins.push(vsockDev);
			devices?.vsock?.attachDevice(vsockDev);
		}
	}
	let ethNet: { addPort?(receive: (frame: Uint8Array) => void | PromiseLike<void>): { send(frame: Uint8Array): Promise<void>; close(): void }; close(): void } | undefined;
	let ethPort: { send(frame: Uint8Array): Promise<void>; close(): void } | undefined;
	let ownedNetStack: { close(): void } | undefined;
	let ownedNetBackend: NetBackend | undefined;
	let ownedTailscale: TailscaleClient | undefined;
	const cleanupNetAndVsock = (): void => {
		try {
			vsockDev?.close?.();
		} catch {
			// ignore
		}
		try {
			void ownedTailscale?.close();
		} catch {
			// ignore
		}
		try {
			ownedNetStack?.close();
		} catch {
			// ignore
		}
		try {
			ownedNetBackend?.close?.();
		} catch {
			// ignore
		}
		try {
			ethPort?.close();
		} catch {
			// ignore
		}
		try {
			ethNet?.close();
		} catch {
			// ignore
		}
	};

	let machine: RuntimeMachine;
	try {
	if (opts.net && runtime.ethernetDevice) {
		if (runtime.ethernetNetwork) {
			ethNet = runtime.ethernetNetwork();
			let resolvedNet: unknown = opts.net;
			const netObjRaw = opts.net as unknown;
			const isRawBackend =
				typeof netObjRaw === "object" &&
				netObjRaw !== null &&
				typeof (netObjRaw as { connect?: unknown }).connect === "function" &&
				typeof (netObjRaw as { send?: unknown }).send !== "function" &&
				typeof (netObjRaw as { sendFrame?: unknown }).sendFrame !== "function" &&
				typeof (netObjRaw as { onFrame?: unknown }).onFrame !== "function";
			if (isRawBackend) {
				const stack = new NetStack({
					backend: netObjRaw as NetBackend,
					...(opts.netTunnel !== undefined ? { tunnel: opts.netTunnel } : {}),
				});
				ownedNetStack = stack;
				resolvedNet = stack;
			} else if (
				netObjRaw === true ||
				(typeof netObjRaw === "object" &&
					netObjRaw !== null &&
					((netObjRaw as { kind?: unknown }).kind === "net" || (netObjRaw as { kind?: unknown }).kind === "wisp"))
			) {
				const spec = netObjRaw === true
					? ({} as {
						kind?: string;
						servers?: readonly string[];
						headers?: Record<string, string>;
						backend?: { kind?: string; servers?: readonly string[]; headers?: Record<string, string> };
						mtu?: number;
						policy?: NetPolicy;
						hostLoopback?: boolean;
						tunnel?: NetTunnel;
						tailscale?: TailscaleSpec;
					})
					: (netObjRaw as {
						kind?: string;
						servers?: readonly string[];
						headers?: Record<string, string>;
						backend?: { kind?: string; servers?: readonly string[]; headers?: Record<string, string> };
						mtu?: number;
						policy?: NetPolicy;
						hostLoopback?: boolean;
						tunnel?: NetTunnel;
						tailscale?: TailscaleSpec;
					});
				const wispSpec =
					spec.kind === "wisp"
						? spec
						: spec.backend?.kind === "wisp"
							? spec.backend
							: undefined;
				let backend: NetBackend;
				if (wispSpec) {
					const rawServers = Array.isArray(wispSpec.servers)
						? wispSpec.servers
						: typeof wispSpec.servers === "string"
							? [wispSpec.servers]
							: [];
					const servers = rawServers.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean);
					if (servers.length === 0) {
						throw new Error("wisp network requires at least one server URL");
					}
					backend = wispBackend(servers, {
						...(wispSpec.headers !== undefined ? { headers: wispSpec.headers } : {}),
						...(opts.log ? { log: opts.log } : {}),
					});
				} else {
					backend = devices?.createNetBackend ? devices.createNetBackend() : ({} as NetBackend);
				}
				if (spec.policy) {
					backend = policyBackend(backend, spec.policy, opts.log ? { log: opts.log } : undefined);
				}
				ownedNetBackend = backend;
				if (spec.tailscale && !opts.netTunnel && !spec.tunnel) {
					ownedTailscale = await startTailscale(
						devices?.loadTailscale as Parameters<typeof startTailscale>[0],
						spec.tailscale as Parameters<typeof startTailscale>[1],
						opts.onTailscale,
						opts.log ?? console.error,
					);
				}
				const tunnel = spec.tunnel ?? opts.netTunnel ?? ownedTailscale;
				const stack = new NetStack({
					backend,
					...(spec.mtu !== undefined ? { mtu: spec.mtu } : {}),
					...(spec.hostLoopback !== undefined ? { hostLoopback: spec.hostLoopback } : {}),
					...(tunnel !== undefined ? { tunnel } : {}),
				});
				ownedNetStack = stack;
				resolvedNet = stack;
			}
			const netObj = resolvedNet as {
				onFrame?: (cb: (frame: Uint8Array) => void) => void;
				sendFrame?: (frame: Uint8Array) => Promise<void> | void;
				send?: (frame: Uint8Array) => Promise<void> | void;
				attach?: (target: { receiveFrame(frame: Uint8Array): void }) => void;
				attachPort?: (port: { send(frame: Uint8Array): Promise<void>; close(): void }, receive: (frame: Uint8Array) => void) => void;
			};
			if (
				typeof ethNet.addPort === "function" &&
				(typeof netObj.onFrame === "function" ||
					typeof netObj.sendFrame === "function" ||
					typeof netObj.send === "function" ||
					typeof netObj.attach === "function" ||
					typeof netObj.attachPort === "function")
			) {
				const rawPort = ethNet.addPort((frame) => {
					devices?.onNetStats?.({ txPackets: 1, txBytes: frame.byteLength });
					if (typeof netObj.sendFrame === "function") return netObj.sendFrame(frame);
					if (typeof netObj.send === "function") return netObj.send(frame);
				});
				ethPort = {
					send(frame: Uint8Array) {
						devices?.onNetStats?.({ rxPackets: 1, rxBytes: frame.byteLength });
						return rawPort.send(frame);
					},
					close() {
						rawPort.close();
					},
				};
				if (typeof netObj.attachPort === "function") {
					netObj.attachPort(ethPort, (frame) => void ethPort?.send(frame));
				} else if (typeof netObj.attach === "function") {
					netObj.attach({
						receiveFrame(frame: Uint8Array) {
							void ethPort?.send(frame);
						},
					});
				} else if (typeof netObj.onFrame === "function") {
					netObj.onFrame((frame) => void ethPort?.send(frame));
				}
			}
			plugins.push(runtime.ethernetDevice(ethNet));
		} else {
			plugins.push(runtime.ethernetDevice(opts.net));
		}
	}

	const cmdArgs = opts.cmdline ? opts.cmdline.split(/\s+/).filter(Boolean) : [];
	if ((opts.cpus ?? 1) === 1 && !opts.restore) {
		const fastBootDefaults: ReadonlyArray<readonly [string, string]> = [
			["rcupdate.rcu_expedited=", "rcupdate.rcu_expedited=1"],
			["dhash_entries=", "dhash_entries=4096"],
			["ihash_entries=", "ihash_entries=4096"],
			["thash_entries=", "thash_entries=1024"],
			["uhash_entries=", "uhash_entries=256"],
		];
		for (const [prefix, arg] of fastBootDefaults) {
			if (!cmdArgs.some((a) => a.startsWith(prefix))) {
				cmdArgs.push(arg);
			}
		}
	}
	if (wasysMounts.length > 0 && !cmdArgs.some((a) => a.startsWith("wasys.mounts="))) {
		cmdArgs.push(`wasys.mounts=${wasysMounts.join(",")}`);
	}
	const initcpio = await resolveInitcpio(opts.initcpio ?? opts.initrd);

	machine = await bootFn({
		...(opts.kernelImage ? { kernelImage: opts.kernelImage } : {}),
		cpus: opts.cpus ?? 1,
		memoryMiB: opts.memoryMiB ?? 512,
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
	} catch (err) {
		cleanupNetAndVsock();
		throw err;
	}

	if (opts.restore?.memory && opts.restore.memory.byteLength > 0) {
		if (machine.memory.buffer.byteLength < opts.restore.memory.byteLength) {
			const pages = Math.ceil((opts.restore.memory.byteLength - machine.memory.buffer.byteLength) / 65536);
			try {
				machine.memory.grow(pages);
			} catch {
				// Ignore grow failure if host memory has a fixed maximum below snapshot size.
			}
		}
		if (machine.memory.buffer.byteLength >= opts.restore.memory.byteLength) {
			new Uint8Array(machine.memory.buffer).set(opts.restore.memory);
		}
	}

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
		tailscale: ownedTailscale,
		hasVsock: Boolean(vsockDev),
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
		registerDynamicMount(slot: string, fs: HostFs | PosixFs, readOnly: boolean): void {
			dynRouter.register(slot, fs, readOnly);
		},
		unregisterDynamicMount(slot: string): void {
			dynRouter.unregister(slot);
		},
		close(): void {
			closedByCaller = true;
			unsubInput?.();
			closeSerialBridge?.();
			cleanupNetAndVsock();
			try {
				stdinController?.close();
			} catch {
				// Already closed
			}
			for (const adapted of adaptedMounts) {
				try {
					void adapted.closeAllHandles?.();
				} catch {
					// ignore
				}
			}
			machine.close();
		},
	};
}
