import assert from "node:assert/strict";
import test from "node:test";

import { MemFs, MountManager, adaptPosixFsToHostFs } from "../src/core/fs.ts";
import type { Fs as PosixFs } from "../src/core/posix-fs.ts";

test("MemFs.rename rejects renaming a directory onto an existing file with ENOTDIR", () => {
	const mfs = new MemFs({ "/file.txt": "keep-me" });
	mfs.mkdir("/dir");
	assert.throws(
		() => mfs.rename("/dir", "/file.txt"),
		(err: { code?: string }) => err.code === "ENOTDIR",
	);
	assert.equal(new TextDecoder().decode(mfs.readFile("/file.txt")), "keep-me");
	assert.equal(mfs.stat("/dir").type, "dir");
});

test("adaptPosixFsToHostFs.mkdir recursive throws ENOTDIR on file and propagates non-ENOENT errors", async () => {
	const created: string[] = [];
	const mock: PosixFs = {
		async getattr(p: string) {
			if (p === "/a") return { type: "file", size: 1, mode: 0o644, mtimeMs: 0 };
			if (p === "/denied") throw Object.assign(new Error("EACCES"), { code: "EACCES" });
			throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		},
		async open() {
			throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		},
		async readdir() {
			return [];
		},
		async mkdir(p: string) {
			created.push(p);
		},
	};
	const hfs = adaptPosixFsToHostFs(mock);

	await assert.rejects(
		() => hfs.mkdir!("/a/b", { recursive: true }),
		(err: { code?: string }) => err.code === "ENOTDIR",
	);
	await assert.rejects(
		() => hfs.mkdir!("/denied/sub", { recursive: true }),
		(err: { code?: string }) => err.code === "EACCES",
	);
	assert.deepEqual(created, []);

	await hfs.mkdir!("/x/y", { recursive: true });
	assert.deepEqual(created, ["/x", "/x/y"]);
});

test("MountManager.resolve normalizes .. traversal and picks longest matching prefix", () => {
	const root = new MemFs({ "/r.txt": "root" });
	const sub = new MemFs({ "/s.txt": "sub" });
	const mgr = new MountManager();
	mgr.mount("/", root);
	mgr.mount("/mnt/data", sub, { readOnly: true });

	const r1 = mgr.resolve("/mnt/data/./sub/../s.txt");
	assert.ok(r1);
	assert.equal(r1.relPath, "/s.txt");
	assert.equal(r1.readOnly, true);

	const r2 = mgr.resolve("/mnt/data/../../r.txt");
	assert.ok(r2);
	assert.equal(r2.relPath, "/r.txt");
	assert.equal(r2.readOnly, false);

	mgr.umount("/mnt/data");
	const r3 = mgr.resolve("/mnt/data/s.txt");
	assert.ok(r3);
	assert.equal(r3.relPath, "/mnt/data/s.txt");
	assert.equal(r3.readOnly, false);
});
