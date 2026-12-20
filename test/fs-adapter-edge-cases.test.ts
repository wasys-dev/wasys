import assert from "node:assert/strict";
import test from "node:test";

import { MemFs } from "../src/core/index.ts";
import { adaptHostFsToVirtioFS } from "../src/core/runtime-adapter.ts";

const ERRNO: Record<string, number> = { ENOTDIR: 20, ENOTEMPTY: 39, EOPNOTSUPP: 95, EINVAL: 22 };

class RecordingFSError extends Error {
	errno: number;
	constructor(code: string, message?: string) {
		super(message ?? code);
		this.errno = ERRNO[code] ?? 5;
	}
}

function makeVfs(files: Record<string, string> = {}) {
	const mfs = new MemFs(files);
	const vfs = adaptHostFsToVirtioFS(mfs, false, RecordingFSError as unknown as new (code: string, message?: string) => Error & { errno: number });
	return { mfs, vfs };
}

// ---- errno mapping ----

test("symlink on an fs without symlink support reports EOPNOTSUPP (errno 95, not EIO)", async () => {
	const { vfs } = makeVfs({ "f.txt": "x" });
	await assert.rejects(
		() => vfs.symlink!(vfs.root, "link", "/f.txt"),
		(err: Error & { errno: number }) => err.errno === 95,
	);
});

// ---- rmdir POSIX semantics (previously delegated to unlink: deleted non-empty dirs and files) ----

test("rmdir on a non-empty directory fails with ENOTEMPTY and keeps the children", async () => {
	const { mfs, vfs } = makeVfs({ "d/inner.txt": "kept" });
	await assert.rejects(
		() => vfs.rmdir!(vfs.root, "d"),
		(err: Error & { errno: number }) => err.errno === 39,
	);
	assert.equal(new TextDecoder().decode(mfs.readFile("/d/inner.txt")), "kept");
});

test("rmdir on a regular file fails with ENOTDIR", async () => {
	const { mfs, vfs } = makeVfs({ "f.txt": "x" });
	await assert.rejects(
		() => vfs.rmdir!(vfs.root, "f.txt"),
		(err: Error & { errno: number }) => err.errno === 20,
	);
	assert.equal(new TextDecoder().decode(mfs.readFile("/f.txt")), "x");
});

test("rmdir on an empty directory succeeds", async () => {
	const { mfs, vfs } = makeVfs();
	mfs.mkdir("/d");
	await vfs.rmdir!(vfs.root, "d");
	assert.throws(() => mfs.stat("/d"), /ENOENT/);
});

// ---- rename keeps interned node identity and repaths descendants ----

test("rename preserves the interned VirtioFsNode object and repaths descendants", async () => {
	const { mfs, vfs } = makeVfs({ "d/x.txt": "content" });
	const dirNode = await vfs.lookup!(vfs.root, "d");
	assert.ok(dirNode, "dir exists");
	const innerBefore = await vfs.lookup!(dirNode!, "x.txt");
	await vfs.rename!(vfs.root, "d", vfs.root, "e");
	// The guest-held node object stays the same instance (a valid WeakMap inode key),
	// and its path now points at the new location.
	assert.equal(dirNode!.path, "/e");
	const dirAgain = await vfs.lookup!(vfs.root, "e");
	assert.equal(dirAgain, dirNode, "same interned node");
	const innerAfter = await vfs.lookup!(dirNode!, "x.txt");
	assert.equal(innerAfter!.path, "/e/x.txt");
	assert.equal(new TextDecoder().decode(mfs.readFile("/e/x.txt")), "content");
});

test("unlink of a directory drops interned descendant nodes", async () => {
	const mfs = new MemFs();
	mfs.mkdir("/d");
	mfs.writeFile("/d/x.txt", new TextEncoder().encode("x"));
	const vfs = adaptHostFsToVirtioFS(mfs, false, RecordingFSError as unknown as new (code: string, message?: string) => Error & { errno: number });
	const dirNode = await vfs.lookup!(vfs.root, "d");
	assert.ok(dirNode);
	const inner = await vfs.lookup!(dirNode!, "x.txt");
	assert.ok(inner);
	await vfs.unlink!(vfs.root, "d");
	assert.throws(() => mfs.stat("/d"), /ENOENT/);
	assert.equal(await vfs.lookup!(vfs.root, "d"), undefined);
	assert.equal(await vfs.lookup!(dirNode!, "x.txt"), undefined, "descendant node no longer resolves");
});
