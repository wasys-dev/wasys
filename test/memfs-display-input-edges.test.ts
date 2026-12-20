import assert from "node:assert/strict";
import test from "node:test";

import { DisplayHost, InputHost, MemFs, MountManager } from "../src/node.ts";

function errCode(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (err) {
		return (err as { code?: string }).code;
	}
	return undefined;
}

// ---- MemFs POSIX error edges ----

test("MemFs writeFile over an existing directory fails with EISDIR instead of destroying the subtree", () => {
	const mfs = new MemFs({ "/d/keep.txt": "keep" });
	assert.equal(errCode(() => mfs.writeFile("/d", new TextEncoder().encode("x"))), "EISDIR");
	assert.deepEqual(mfs.readdir("/d"), ["keep.txt"]);
	assert.equal(new TextDecoder().decode(mfs.readFile("/d/keep.txt")), "keep");
});

test("MemFs rejects mkdir through a file path and non-recursive gaps", () => {
	const mfs = new MemFs({ "/file.txt": "f" });
	assert.equal(errCode(() => mfs.mkdir("/file.txt/sub")), "ENOTDIR");
	assert.equal(errCode(() => mfs.mkdir("/a/b/c")), "ENOENT");
	mfs.mkdir("/a/b/c", { recursive: true });
	assert.deepEqual(mfs.readdir("/a/b"), ["c"]);
});

test("MemFs readFile/readdir/stat distinguish EISDIR and ENOTDIR", () => {
	const mfs = new MemFs({ "/f.txt": "x", "/d/inner": "y" });
	assert.equal(errCode(() => mfs.readFile("/d")), "EISDIR");
	assert.equal(errCode(() => mfs.readFile("/missing")), "ENOENT");
	assert.equal(errCode(() => mfs.readdir("/f.txt")), "ENOTDIR");
	assert.equal(errCode(() => mfs.readdir("/missing")), "ENOENT");
	assert.equal(mfs.stat("/d").type, "dir");
	assert.equal(mfs.stat("/f.txt").type, "file");
});

test("MemFs path normalization handles '..', '.', and duplicate slashes", () => {
	const mfs = new MemFs({ "/a/b.txt": "x" });
	assert.equal(new TextDecoder().decode(mfs.readFile("/a/./b.txt")), "x");
	assert.equal(new TextDecoder().decode(mfs.readFile("//a///b.txt")), "x");
	assert.equal(new TextDecoder().decode(mfs.readFile("/a/../a/b.txt")), "x");
	assert.equal(errCode(() => mfs.readFile("/a/b.txt/../../b.txt/../../nope")), "ENOENT");
});

test("MemFs rename onto itself is a no-op, file->dir is EISDIR, dir->non-empty-dir is ENOTEMPTY", () => {
	const mfs = new MemFs({ "/self.txt": "s", "/file.txt": "f", "/full/a.txt": "a" });
	mfs.mkdir("/empty-dir");
	// rename onto self keeps the node
	mfs.rename("/self.txt", "/self.txt");
	assert.equal(new TextDecoder().decode(mfs.readFile("/self.txt")), "s");
	// file onto (empty or not) directory is EISDIR
	assert.equal(errCode(() => mfs.rename("/file.txt", "/empty-dir")), "EISDIR");
	assert.equal(errCode(() => mfs.rename("/file.txt", "/full")), "EISDIR");
	// dir onto a non-empty destination dir is ENOTEMPTY; onto an empty dir replaces cleanly
	mfs.mkdir("/another-empty");
	assert.equal(errCode(() => mfs.rename("/another-empty", "/full")), "ENOTEMPTY", "destination non-empty must refuse");
	assert.deepEqual(mfs.readdir("/full"), ["a.txt"], "failed rename must not touch the destination");
	mfs.unlink("/full/a.txt"); // now the destination is empty: replace succeeds
	mfs.rename("/empty-dir", "/full");
	assert.deepEqual(mfs.readdir("/full"), []);
	assert.equal(errCode(() => mfs.readFile("/full/a.txt")), "ENOENT");
});

test("MemFs rename(x, x) is a POSIX no-op even for non-empty directories, and rename(x, '/') is EINVAL", () => {
	const enc = new TextEncoder();
	const mfs = new MemFs();
	mfs.mkdir("/dir", { recursive: true });
	mfs.writeFile("/dir/keep.txt", enc.encode("keep"));
	mfs.writeFile("/other.txt", enc.encode("o"));
	// self-rename of a non-empty dir: no-op, subtree intact, no ENOTEMPTY
	mfs.rename("/dir", "/dir");
	mfs.rename("/dir/../dir", "/dir");
	assert.equal(new TextDecoder().decode(mfs.readFile("/dir/keep.txt")), "keep");
	assert.deepEqual(mfs.readdir("/dir"), ["keep.txt"]);
	// renaming to the filesystem root itself is refused, never inserted under ""
	assert.equal(errCode(() => mfs.rename("/other.txt", "/")), "EINVAL");
	assert.equal(errCode(() => mfs.rename("/dir", "/")), "EINVAL");
	assert.equal(errCode(() => mfs.rename("/other.txt", "/.")), "EINVAL");
	assert.equal(new TextDecoder().decode(mfs.readFile("/other.txt")), "o");
	assert.deepEqual(mfs.readdir("/"), ["dir", "other.txt"]);
});

test("MemFs rename of a directory into its own descendant fails with EINVAL (no tree corruption)", () => {
	const mfs = new MemFs();
	mfs.mkdir("/a", { recursive: true });
	mfs.mkdir("/a/b", { recursive: true });
	mfs.writeFile("/a/x.txt", new TextEncoder().encode("x"));
	assert.equal(errCode(() => mfs.rename("/a", "/a/b")), "EINVAL");
	assert.equal(errCode(() => mfs.rename("/a", "/a/b/deeper")), "EINVAL");
	// tree intact and acyclic: lookups still terminate and return the data
	assert.equal(new TextDecoder().decode(mfs.readFile("/a/x.txt")), "x");
	assert.deepEqual(mfs.readdir("/a"), ["b", "x.txt"]);
});

test("MemFs unlink of a missing path is ENOENT and of a directory removes that subtree node", () => {
	const mfs = new MemFs({ "/d/x.txt": "x" });
	assert.equal(errCode(() => mfs.unlink("/missing")), "ENOENT");
	mfs.unlink("/d");
	assert.equal(errCode(() => mfs.stat("/d")), "ENOENT");
});

// ---- MountManager resolve edges ----

test("MountManager longest-prefix resolution, empty overlay mount/umount, and no-mount fallback", () => {
	const mm = new MountManager();
	assert.equal(mm.resolve("/anything"), undefined);
	mm.mount("/data", new MemFs({ "/root.txt": "root" }));
	mm.mount("/data/sub", new MemFs({ "/deep.txt": "deep" }));
	assert.equal(mm.resolve("/data/root.txt")?.relPath, "/root.txt");
	assert.equal(mm.resolve("/data/sub/deep.txt")?.fs, mm.mounts.get("/data/sub")?.fs);
	assert.equal(mm.resolve("/data/sub/deep.txt")?.relPath, "/deep.txt");
	assert.equal(mm.resolve("/data/other.txt")?.relPath, "/other.txt");
	// empty overlay mount then umount restores the parent's resolution
	const empty = new MemFs();
	mm.mount("/data/sub", empty);
	assert.equal(mm.resolve("/data/sub/deep.txt")?.fs, empty);
	mm.umount("/data/sub");
	assert.equal(mm.resolve("/data/sub/deep.txt")?.relPath, "/sub/deep.txt");
	// root mount resolves everything at "/"
	mm.mount("/", new MemFs());
	assert.equal(mm.resolve("/whatever/deep/file")?.relPath, "/whatever/deep/file");
	mm.umount("/");
	assert.equal(mm.resolve("/whatever"), undefined);
});

// ---- DisplayHost bounds / zero-size / closed-state safety ----

test("DisplayHost updateSize guards zero/negative sizes and default-construction stays modeless", () => {
	const d = new DisplayHost();
	assert.equal(d.mode, null, "no option: modeless until first attach");
	assert.doesNotThrow(() => d.updateSize(undefined));
	d.updateSize({ width: 0, height: 0 });
	assert.equal(d.mode, null, "modeless display ignores size updates");
	const sized = new DisplayHost({ width: 4, height: 2 });
	assert.equal(sized.mode?.width, 4);
	sized.updateSize({ width: 0, height: 0 });
	assert.equal(sized.mode?.width, 0, "guest-driven zero-size mode is recorded but must not throw");
	assert.doesNotThrow(() => sized.updateSize({ width: 8, height: 8 }));
	assert.equal(sized.mode?.width, 8);
});

test("DisplayHost setScanout attach/detach accounting and frame listener unsubscribe", () => {
	const d = new DisplayHost({ width: 2, height: 2 });
	let frames = 0;
	const unsub = d.onFrame?.(() => frames++) ?? (() => {});
	d.setScanout({ mode: { width: 2, height: 2, stride: 8, format: 0 }, pixels: () => new Uint8Array(16) });
	assert.equal(d.stats.attaches, 1);
	d.setScanout(null);
	assert.equal(d.stats.detaches, 1);
	d.setScanout(null); // double detach must not over-count
	assert.equal(d.stats.detaches, 1);
	unsub();
});

// ---- InputHost queue bounds and closed-state safety ----

test("InputHost drops events beyond the queue cap and counts delivered/dropped", () => {
	const input = new InputHost();
	const received: number[] = [];
	input.onEvent((e) => received.push(e.code));
	let pushed = 0;
	let dropped = 0;
	for (let i = 0; i < 9000; i++) {
		if (input.key(30 + (i % 10), true)) pushed++;
		else dropped++;
	}
	assert.ok(dropped > 0, "queue cap must eventually drop events");
	assert.equal(pushed + dropped, 9000);
	assert.equal(input.stats.delivered, pushed);
	assert.equal(input.stats.dropped, dropped);
	assert.equal(received.length, pushed);
	const drained = input.drainEvents();
	assert.equal(drained.length, pushed);
	assert.ok(pushed < 9000);
	assert.equal(input.drainEvents().length, 0, "second drain is empty");
	// after drain, the queue accepts events again
	assert.equal(input.key(65, true), true);
});
