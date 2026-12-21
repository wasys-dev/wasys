import type { Fs as PosixFs } from "./posix-fs.ts";
import type { FileStat, HostFs, MountOptions } from "./types.ts";

export function isPosixFs(fs: HostFs | PosixFs): fs is PosixFs {
	return typeof (fs as PosixFs).getattr === "function" && typeof (fs as PosixFs).open === "function";
}

/**
 * Adapt an Unkernel-compatible POSIX `Fs` (e.g. `MemoryFs`) into `wasys`'s `HostFs`.
 */
export function adaptPosixFsToHostFs(pfs: PosixFs): HostFs {
	const openReader = (path: string) => pfs.open(path, { read: true, write: false, truncate: false, append: false });

	return {
		async readFile(p: string): Promise<Uint8Array> {
			const file = await openReader(p);
			try {
				const chunks: Uint8Array[] = [];
				let total = 0;
				let off = 0;
				for (;;) {
					const chunk = await file.read(off, 65536);
					if (chunk.length === 0) break;
					chunks.push(chunk);
					total += chunk.length;
					off += chunk.length;
				}
				if (chunks.length === 1) return chunks[0]!;
				const out = new Uint8Array(total);
				let pos = 0;
				for (const c of chunks) {
					out.set(c, pos);
					pos += c.length;
				}
				return out;
			} finally {
				await file.close?.();
			}
		},
		async readRange(p, offset, length) {
			if (length <= 0) return new Uint8Array(0);
			const file = await openReader(p);
			try {
				return await file.read(offset, length);
			} finally {
				await file.close?.();
			}
		},
		async openRead(p) {
			// Keep the underlying handle across virtio-fs reads, even if the path is renamed.
			const file = await openReader(p);
			let closed = false;
			return {
				async read(offset, length) {
					if (closed) throw Object.assign(new Error(`EBADF: ${p}`), { code: "EBADF" });
					if (length <= 0) return new Uint8Array(0);
					return file.read(offset, length);
				},
				async close() {
					if (closed) return;
					closed = true;
					await file.close?.();
				},
			};
		},
		async writeFile(p: string, data: Uint8Array): Promise<void> {
			let file;
			try {
				file = await pfs.open(p, { read: false, write: true, truncate: true, append: false });
			} catch (err) {
				const code = (err as { code?: string })?.code;
				if (code !== "ENOENT" || !pfs.create) {
					throw err;
				}
				file = await pfs.create(p, 0o644);
			}
			try {
				if (!file.write) throw Object.assign(new Error(`EROFS: ${p}`), { code: "EROFS" });
				let off = 0;
				while (off < data.length) {
					const n = await file.write(off, data.subarray(off));
					if (n <= 0) break;
					off += n;
				}
			} finally {
				await file.close?.();
			}
		},
		async mkdir(p: string, opts?: { recursive?: boolean }): Promise<void> {
			if (!pfs.mkdir) throw Object.assign(new Error(`EROFS: ${p}`), { code: "EROFS" });
			if (!opts?.recursive) {
				await pfs.mkdir(p, 0o755);
				return;
			}
			const parts = normalizePath(p).slice(1).split("/").filter(Boolean);
			let cur = "";
			for (const part of parts) {
				cur += "/" + part;
				let exists = false;
				try {
					const st = await pfs.getattr(cur);
					if (st.type !== "dir") {
						throw Object.assign(new Error(`ENOTDIR: ${cur}`), { code: "ENOTDIR" });
					}
					exists = true;
				} catch (err) {
					const code = (err as { code?: string })?.code;
					if (code !== "ENOENT") throw err;
				}
				if (!exists) {
					await pfs.mkdir(cur, 0o755);
				}
			}
		},
		async readdir(p: string): Promise<string[]> {
			const entries = await pfs.readdir(p);
			return entries.map((e) => e.name);
		},
		async stat(p: string): Promise<FileStat> {
			const st = await pfs.getattr(p);
			return {
				type: st.type === "symlink" ? "symlink" : st.type === "dir" ? "dir" : "file",
				size: st.size ?? 0,
				mode: st.mode ?? (st.type === "dir" ? 0o755 : 0o644),
				mtimeMs: st.mtimeMs ?? 0,
			};
		},
		async unlink(p: string): Promise<void> {
			if (!pfs.remove) throw Object.assign(new Error(`EROFS: ${p}`), { code: "EROFS" });
			await pfs.remove(p, false);
		},
		async rename(oldPath: string, newPath: string): Promise<void> {
			if (!pfs.rename) throw Object.assign(new Error(`EROFS: ${oldPath}`), { code: "EROFS" });
			await pfs.rename(oldPath, newPath);
		},
		async symlink(target: string, linkPath: string): Promise<void> {
			if (!pfs.symlink) throw Object.assign(new Error(`EOPNOTSUPP: ${linkPath}`), { code: "EOPNOTSUPP" });
			await pfs.symlink(linkPath, target);
		},
		async readlink(p: string): Promise<string> {
			if (!pfs.readlink) throw Object.assign(new Error(`EINVAL: ${p}`), { code: "EINVAL" });
			return pfs.readlink(p);
		},
	};
}

interface MemNode {
	type: "file" | "dir";
	data?: Uint8Array;
	mode: number;
	mtimeMs: number;
	children?: Map<string, MemNode>;
}

function normalizePath(p: string): string {
	const parts = p.split("/").filter((s) => s.length > 0 && s !== ".");
	const out: string[] = [];
	for (const part of parts) {
		if (part === "..") {
			out.pop();
		} else {
			out.push(part);
		}
	}
	return "/" + out.join("/");
}

function splitParent(p: string): { parent: string; name: string } {
	const norm = normalizePath(p);
	if (norm === "/") return { parent: "/", name: "" };
	const idx = norm.lastIndexOf("/");
	return {
		parent: idx === 0 ? "/" : norm.slice(0, idx),
		name: norm.slice(idx + 1),
	};
}

/**
 * Lightweight in-memory HostFs implementation (compatible with `vm.mount()`).
 */
export class MemFs implements HostFs {
	private root: MemNode = {
		type: "dir",
		mode: 0o755,
		mtimeMs: Date.now(),
		children: new Map(),
	};

	constructor(initialFiles?: Record<string, string | Uint8Array>) {
		if (initialFiles) {
			const enc = new TextEncoder();
			for (const [k, v] of Object.entries(initialFiles)) {
				const norm = normalizePath(k);
				const { parent } = splitParent(norm);
				if (parent !== "/") {
					this.mkdir(parent, { recursive: true });
				}
				this.writeFile(norm, typeof v === "string" ? enc.encode(v) : v);
			}
		}
	}

	private lookup(path: string): MemNode | undefined {
		const norm = normalizePath(path);
		if (norm === "/") return this.root;
		let cur: MemNode = this.root;
		for (const part of norm.slice(1).split("/")) {
			if (cur.type !== "dir" || !cur.children) return undefined;
			const next = cur.children.get(part);
			if (!next) return undefined;
			cur = next;
		}
		return cur;
	}

	readFile(path: string): Uint8Array {
		const node = this.lookup(path);
		if (!node) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
		if (node.type !== "file") throw Object.assign(new Error(`EISDIR: ${path}`), { code: "EISDIR" });
		return node.data ? new Uint8Array(node.data) : new Uint8Array(0);
	}

	writeFile(path: string, data: Uint8Array): void {
		const norm = normalizePath(path);
		const { parent, name } = splitParent(norm);
		if (!name) throw Object.assign(new Error(`EISDIR: ${path}`), { code: "EISDIR" });
		const dir = this.lookup(parent);
		if (!dir || dir.type !== "dir" || !dir.children) {
			throw Object.assign(new Error(`ENOENT: ${parent}`), { code: "ENOENT" });
		}
		const existing = dir.children.get(name);
		if (existing?.type === "dir") {
			throw Object.assign(new Error(`EISDIR: ${path}`), { code: "EISDIR" });
		}
		dir.children.set(name, {
			type: "file",
			data: new Uint8Array(data),
			mode: 0o644,
			mtimeMs: Date.now(),
		});
	}

	mkdir(path: string, opts?: { recursive?: boolean }): void {
		const norm = normalizePath(path);
		if (norm === "/") return;
		const parts = norm.slice(1).split("/");
		let cur = this.root;
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i]!;
			const existing = cur.children?.get(part);
			if (existing) {
				if (existing.type !== "dir") {
					throw Object.assign(new Error(`ENOTDIR: ${path}`), { code: "ENOTDIR" });
				}
				cur = existing;
			} else {
				if (!opts?.recursive && i < parts.length - 1) {
					throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
				}
				const created: MemNode = {
					type: "dir",
					mode: 0o755,
					mtimeMs: Date.now(),
					children: new Map(),
				};
				cur.children!.set(part, created);
				cur = created;
			}
		}
	}

	readdir(path: string): string[] {
		const node = this.lookup(path);
		if (!node) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
		if (node.type !== "dir" || !node.children) {
			throw Object.assign(new Error(`ENOTDIR: ${path}`), { code: "ENOTDIR" });
		}
		return Array.from(node.children.keys());
	}

	stat(path: string): FileStat {
		const node = this.lookup(path);
		if (!node) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
		return {
			type: node.type,
			size: node.type === "file" ? (node.data?.byteLength ?? 0) : 0,
			mode: node.mode,
			mtimeMs: node.mtimeMs,
		};
	}

	unlink(path: string): void {
		const { parent, name } = splitParent(path);
		const dir = this.lookup(parent);
		if (!dir || dir.type !== "dir" || !dir.children || !dir.children.has(name)) {
			throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
		}
		dir.children.delete(name);
	}

	rename(oldPath: string, newPath: string): void {
		const oldNorm = normalizePath(oldPath);
		const node = this.lookup(oldNorm);
		if (!node) throw Object.assign(new Error(`ENOENT: ${oldPath}`), { code: "ENOENT" });
		const newNorm = normalizePath(newPath);
		// POSIX: rename(x, x) is a no-op, even for non-empty directories.
		if (newNorm === oldNorm) return;
		const src = splitParent(oldNorm);
		const dst = splitParent(newNorm);
		if (!dst.name) {
			throw Object.assign(new Error(`EINVAL: cannot rename to '${newPath}'`), { code: "EINVAL" });
		}
		const dstDir = this.lookup(dst.parent);
		const srcDir = this.lookup(src.parent);
		if (!dstDir || dstDir.type !== "dir" || !dstDir.children || !srcDir?.children) {
			throw Object.assign(new Error(`ENOENT: ${newPath}`), { code: "ENOENT" });
		}
		// Renaming a directory into its own descendant would corrupt the tree (self-reference).
		if (node.type === "dir" && (dst.parent === oldNorm || dst.parent.startsWith(oldNorm + "/"))) {
			throw Object.assign(new Error(`EINVAL: cannot rename '${oldPath}' into its own descendant '${newPath}'`), { code: "EINVAL" });
		}
		// POSIX: renaming onto a directory only replaces an *empty* directory, a
		// file can never replace a directory, and a directory can never replace a file.
		const dstExisting = dstDir.children.get(dst.name);
		if (dstExisting?.type === "dir") {
			if (node.type !== "dir") {
				throw Object.assign(new Error(`EISDIR: cannot rename file '${oldPath}' onto directory '${newPath}'`), { code: "EISDIR" });
			}
			if (dstExisting.children && dstExisting.children.size > 0) {
				throw Object.assign(new Error(`ENOTEMPTY: '${newPath}'`), { code: "ENOTEMPTY" });
			}
		} else if (dstExisting?.type === "file" && node.type === "dir") {
			throw Object.assign(new Error(`ENOTDIR: cannot rename directory '${oldPath}' onto file '${newPath}'`), { code: "ENOTDIR" });
		}
		srcDir.children.delete(src.name);
		dstDir.children.set(dst.name, node);
	}
}

export class MountManager {
	readonly mounts = new Map<string, { fs: HostFs; readOnly: boolean }>();

	mount(path: string, fs: HostFs | PosixFs, opts: MountOptions = {}): void {
		const norm = normalizePath(path);
		const adapted = isPosixFs(fs) ? adaptPosixFsToHostFs(fs) : fs;
		this.mounts.set(norm, { fs: adapted, readOnly: opts.readOnly ?? false });
	}

	umount(path: string): void {
		this.mounts.delete(normalizePath(path));
	}

	resolve(guestPath: string): { fs: HostFs; relPath: string; readOnly: boolean } | undefined {
		const norm = normalizePath(guestPath);
		let bestPrefix = "";
		let bestEntry: { fs: HostFs; readOnly: boolean } | undefined;
		for (const [prefix, entry] of this.mounts) {
			if (norm === prefix || norm.startsWith(prefix === "/" ? "/" : prefix + "/")) {
				if (prefix.length > bestPrefix.length) {
					bestPrefix = prefix;
					bestEntry = entry;
				}
			}
		}
		if (!bestEntry) return undefined;
		const rel = bestPrefix === "/" ? norm : norm.slice(bestPrefix.length) || "/";
		return { fs: bestEntry.fs, relPath: rel, readOnly: bestEntry.readOnly };
	}
}
