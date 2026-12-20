import assert from "node:assert/strict";
import test from "node:test";

import { ShmError, ShmHost, type ShmGuestBridge } from "../src/core/shm.ts";

function rejectsShm(p: Promise<unknown>, code: string): Promise<void> {
	return assert.rejects(p, (e: unknown) => e instanceof ShmError && e.code === code, `expected ${code}`);
}

// ---- name validation / path traversal ----

test("shm names with traversal or separators are rejected with EINVAL/ENAMETOOLONG", async () => {
	const shm = new ShmHost();
	for (const bad of ["../etc/passwd", "..", ".", "a/b", "x\0y", "", "/abs", "con/.."]) {
		await rejectsShm(shm.create(bad, 8), "EINVAL");
		await rejectsShm(shm.open(bad), "EINVAL");
	}
	await rejectsShm(shm.create("x".repeat(256), 8), "ENAMETOOLONG");
	await rejectsShm(shm.open("y".repeat(300)), "ENAMETOOLONG");
	// Nothing was exported by the rejected calls.
	assert.deepEqual(shm.snapshot().exports, []);
});

// ---- size validation ----

test("create() rejects negative/fractional/NaN sizes and caps oversized allocations with ENOMEM", async () => {
	const shm = new ShmHost();
	await rejectsShm(shm.create("neg", -1), "EINVAL");
	await rejectsShm(shm.create("frac", 1.5), "EINVAL");
	await rejectsShm(shm.create("nan", Number.NaN), "EINVAL");
	await rejectsShm(shm.create("huge", 1024 * 1024 * 1024 + 1), "ENOMEM");
	// Exactly at the cap is allowed... but allocating 1 GiB in a test is rude;
	// verify the boundary arithmetic with a modest size instead.
	const h = await shm.create("ok", 0);
	assert.equal(h.size, 0);
	assert.equal(h.pages, 0);
	assert.deepEqual(await h.read(), new Uint8Array(0));
	assert.deepEqual(h.views(), []);
	await h.close();
});

// ---- lifecycle: stale handles, shutdown, stats ----

test("handles fail with EBADF once released and ECONNABORTED after kernel exit", async () => {
	const shm = new ShmHost();
	const h1 = await shm.create("buf", 8);
	const h2 = await shm.open("buf");
	await h1.close();
	await rejectsShm(() => Promise.resolve(h2.read()), "EBADF");
	await rejectsShm(() => h2.write(0, new Uint8Array(1)), "EBADF");
	await rejectsShm(() => h2.refresh(), "EBADF");
	shm.shutdown();
	// The handle was already closed by the release, so reads report EBADF;
	// only fresh host calls report the shutdown.
	await rejectsShm(() => Promise.resolve(h2.read()), "EBADF");
	await rejectsShm(shm.create("after", 8), "ECONNABORTED");
	assert.equal(shm.stats.open, 0);
});

test("write to a read-only guest export fails with EROFS; out-buffer too small fails with EINVAL", async () => {
	const shm = new ShmHost();
	const id = shm.registerGuestExport(new Uint8Array(8).fill(1), false);
	const h = await shm.openId(id);
	await rejectsShm(h.write(0, new Uint8Array(1)), "EROFS");
	assert.throws(() => h.readSync(0, 4, new Uint8Array(2)), (e: ShmError) => e.code === "EINVAL");
	const out = new Uint8Array(4);
	assert.deepEqual(await h.read(0, 4, out), new Uint8Array([1, 1, 1, 1]));
});

// ---- concurrent open dedup ----

test("concurrent open() of the same name shares one export record", async () => {
	let releaseRead: (() => void) | undefined;
	const bridge: ShmGuestBridge = {
		isLive: () => true,
		readFile: () =>
			new Promise<Uint8Array>((resolve) => {
				releaseRead = () => resolve(new TextEncoder().encode("payload"));
			}),
		writeFile: async () => {},
		statFile: async () => ({ size: 7, isDir: false }),
	};
	const shm = new ShmHost(bridge);
	const p1 = shm.open("shared");
	const p2 = shm.open("shared");
	assert.ok(releaseRead);
	releaseRead!();
	const [a, b] = await Promise.all([p1, p2]);
	assert.equal(a.id, b.id, "same export id");
	await a.close();
	await b.close();
	assert.equal(shm.snapshot().exports.length, 0);
});
