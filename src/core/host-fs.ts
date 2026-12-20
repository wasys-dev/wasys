import { MountManager } from "./fs.ts";
import type { FileStat, HostFs, MountOptions, MountSpec } from "./types.ts";

export type HostFsRequest =
	| { op: "stat"; path: string }
	| { op: "readdir"; path: string }
	| { op: "read"; path: string }
	| { op: "write"; path: string; data: Uint8Array }
	| { op: "mkdir"; path: string; recursive?: boolean }
	| { op: "unlink"; path: string }
	| { op: "rename"; oldPath: string; newPath: string };

export type HostFsResponse =
	| { ok: true; stat?: FileStat; entries?: string[]; data?: Uint8Array }
	| { ok: false; code: string; message: string };

export function createHostFsMount(path: string, fs: HostFs, opts?: MountOptions): MountSpec {
	return { path, fs, ...(opts?.readOnly !== undefined ? { readOnly: opts.readOnly } : {}) };
}

/**
 * 9P / virtio-fs host mount request dispatcher backed by `MountManager`.
 */
export class HostFsBridge {
	readonly mounts: MountManager;

	constructor(mounts = new MountManager()) {
		this.mounts = mounts;
	}

	mount(path: string, fs: HostFs, opts?: MountOptions): void {
		this.mounts.mount(path, fs, opts);
	}

	umount(path: string): void {
		this.mounts.umount(path);
	}

	async dispatch(req: HostFsRequest): Promise<HostFsResponse> {
		try {
			switch (req.op) {
			case "stat": {
				const resolved = this.mounts.resolve(req.path);
				if (!resolved) return { ok: false, code: "ENOENT", message: `No mount for ${req.path}` };
				return { ok: true, stat: await resolved.fs.stat(resolved.relPath) };
			}
			case "readdir": {
				const resolved = this.mounts.resolve(req.path);
				if (!resolved) return { ok: false, code: "ENOENT", message: `No mount for ${req.path}` };
				return { ok: true, entries: await resolved.fs.readdir(resolved.relPath) };
			}
			case "read": {
				const resolved = this.mounts.resolve(req.path);
				if (!resolved) return { ok: false, code: "ENOENT", message: `No mount for ${req.path}` };
				return { ok: true, data: new Uint8Array(await resolved.fs.readFile(resolved.relPath)) };
			}
			case "write": {
				const resolved = this.mounts.resolve(req.path);
				if (!resolved) return { ok: false, code: "ENOENT", message: `No mount for ${req.path}` };
				if (resolved.readOnly) return { ok: false, code: "EROFS", message: `Read-only mount: ${req.path}` };
				await resolved.fs.writeFile(resolved.relPath, req.data);
				return { ok: true };
			}
			case "mkdir": {
				const resolved = this.mounts.resolve(req.path);
				if (!resolved) return { ok: false, code: "ENOENT", message: `No mount for ${req.path}` };
				if (resolved.readOnly) return { ok: false, code: "EROFS", message: `Read-only mount: ${req.path}` };
				await resolved.fs.mkdir(resolved.relPath, { recursive: req.recursive });
				return { ok: true };
			}
			case "unlink": {
				const resolved = this.mounts.resolve(req.path);
				if (!resolved) return { ok: false, code: "ENOENT", message: `No mount for ${req.path}` };
				if (resolved.readOnly) return { ok: false, code: "EROFS", message: `Read-only mount: ${req.path}` };
				await resolved.fs.unlink(resolved.relPath);
				return { ok: true };
			}
			case "rename": {
				const oldRes = this.mounts.resolve(req.oldPath);
				const newRes = this.mounts.resolve(req.newPath);
				if (!oldRes || !newRes) return { ok: false, code: "ENOENT", message: `No mount for rename` };
				if (oldRes.fs !== newRes.fs) return { ok: false, code: "EXDEV", message: `Cross-mount rename` };
				if (oldRes.readOnly) return { ok: false, code: "EROFS", message: `Read-only mount: ${req.oldPath}` };
				if (!oldRes.fs.rename) return { ok: false, code: "ENOTSUP", message: "rename not supported" };
				await oldRes.fs.rename(oldRes.relPath, newRes.relPath);
				return { ok: true };
			}
			default:
				// Requests come over worker RPC: an unknown op must be rejected,
				// never fall through to an `undefined` response.
				return { ok: false, code: "EINVAL", message: `Unknown HostFs op: ${(req as { op?: unknown }).op === undefined ? "(missing)" : String((req as { op: unknown }).op)}` };
			}
		} catch (err) {
			const e = err as Error & { code?: string };
			return {
				ok: false,
				code: e.code ?? "EIO",
				message: e.message ?? String(err),
			};
		}
	}
}

export { HostFsBridge as NinePDispatcher };
