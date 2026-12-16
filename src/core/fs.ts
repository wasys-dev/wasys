import type { FileStat, HostFs, MountOptions } from "./types.ts";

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
		const { parent, name } = splitParent(path);
		if (!name) throw Object.assign(new Error(`EISDIR: ${path}`), { code: "EISDIR" });
		const dir = this.lookup(parent);
		if (!dir || dir.type !== "dir" || !dir.children) {
			throw Object.assign(new Error(`ENOENT: ${parent}`), { code: "ENOENT" });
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
		const node = this.lookup(oldPath);
		if (!node) throw Object.assign(new Error(`ENOENT: ${oldPath}`), { code: "ENOENT" });
		const src = splitParent(oldPath);
		const dst = splitParent(newPath);
		const dstDir = this.lookup(dst.parent);
		const srcDir = this.lookup(src.parent);
		if (!dstDir || dstDir.type !== "dir" || !dstDir.children || !srcDir?.children) {
			throw Object.assign(new Error(`ENOENT: ${newPath}`), { code: "ENOENT" });
		}
		srcDir.children.delete(src.name);
		dstDir.children.set(dst.name, node);
	}
}

export class MountManager {
	readonly mounts = new Map<string, { fs: HostFs; readOnly: boolean }>();

	mount(path: string, fs: HostFs, opts: MountOptions = {}): void {
		const norm = normalizePath(path);
		this.mounts.set(norm, { fs, readOnly: opts.readOnly ?? false });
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
