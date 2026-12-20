import assert from "node:assert/strict";
import test from "node:test";

import { CowDisk, MemoryOverlayStore, openDataDisk } from "../src/core/disk.ts";
import type { BlockDevice, OverlayStore } from "../src/core/disk.ts";

function tinyBase(sizeBytes = 4 * 1024): BlockDevice {
	const buf = new Uint8Array(sizeBytes);
	for (let i = 0; i < sizeBytes; i++) buf[i] = i & 0xff;
	return { sectorSize: 512, sizeBytes, readOnly: false, read: (o, l) => buf.subarray(o, o + l) };
}

// ---- bounds checks ----

test("CowDisk rejects negative/fractional/OOB reads and writes with RangeError", async () => {
	const disk = new CowDisk(tinyBase());
	for (const bad of [
		[-1, 4],
		[0.5, 4],
		[Number.NaN, 4],
		[0, -4],
		[0, 4097],
		[4096, 1],
	]) {
		await assert.rejects(() => disk.read(bad[0]!, bad[1]!), RangeError, `read(${bad[0]},${bad[1]}) must throw`);
	}
	await assert.rejects(() => disk.write(-1, new Uint8Array(4)), RangeError);
	await assert.rejects(() => disk.write(4094, new Uint8Array(4)), RangeError);
	// zero-length read at the very end is legal
	assert.equal((await disk.read(4096, 0)).byteLength, 0);
});

test("CowDisk handles unaligned reads spanning three chunks correctly", async () => {
	const disk = new CowDisk(tinyBase(), { chunkSize: 1024 });
	const data = await disk.read(1000, 100); // spans chunks 0,1 (and touches chunk 1 only)
	assert.equal(data.byteLength, 100);
	for (let i = 0; i < 100; i++) {
		assert.equal(data[i], (1000 + i) & 0xff);
	}
	// Write across a chunk boundary, then read back through the cache.
	await disk.write(1020, new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]));
	const back = await disk.read(1018, 8);
	assert.deepEqual(Array.from(back), [250, 251, 0xaa, 0xbb, 0xcc, 0xdd, 0, 1]);
});

// ---- close idempotency and post-close guards ----

test("CowDisk.close is idempotent: overlay/base close once, ops after close are EBADF", async () => {
	let overlayCloses = 0, baseCloses = 0;
	const overlay: OverlayStore = new MemoryOverlayStore();
	const countingOverlay: OverlayStore = {
		getChunk: (i) => overlay.getChunk(i),
		setChunk: (i, d) => overlay.setChunk(i, d),
		deleteChunk: (i) => overlay.deleteChunk(i),
		clear: () => overlay.clear(),
		close: () => { overlayCloses++; },
	};
	const base = tinyBase();
	const countingBase: BlockDevice = { ...base, close: () => { baseCloses++; } };
	const disk = new CowDisk(countingBase, { overlay: countingOverlay });
	await disk.write(0, new Uint8Array([1]));
	await disk.close();
	await disk.close();
	await disk.close();
	assert.equal(overlayCloses, 1);
	assert.equal(baseCloses, 1);
	await assert.rejects(() => disk.read(0, 4), /EBADF: CowDisk is closed/);
	await assert.rejects(() => disk.write(0, new Uint8Array(1)), /EBADF: CowDisk is closed/);
	await assert.rejects(() => disk.flush(), /EBADF: CowDisk is closed/);
});

test("read-only CowDisk keeps refusing writes with EROFS", async () => {
	const disk = new CowDisk(tinyBase(), { readOnly: true });
	await assert.rejects(() => disk.write(0, new Uint8Array(1)), /EROFS/);
});

// ---- overlay isolation ----

test("MemoryOverlayStore copies chunks both ways: store and caller never share buffers", async () => {
	const store = new MemoryOverlayStore();
	const original = new Uint8Array([1, 2, 3]);
	store.setChunk(5, original);
	original[0] = 0xff;
	assert.equal(store.getChunk(5)![0], 1, "caller mutation must not reach the store");
	const got = store.getChunk(5)!;
	got[1] = 0xee;
	assert.equal(store.getChunk(5)![1], 2, "store must hand out copies");
	assert.deepEqual(store.listChunks(), [5]);
});

// ---- openDataDisk ----

test("openDataDisk seeds from initial bytes and persists writes through the overlay", async () => {
	const disk = openDataDisk({ initial: new Uint8Array([7, 7, 7, 7, 7, 7, 7, 7]), sizeBytes: 64, chunkSize: 32 });
	const first = await disk.read(0, 8);
	assert.deepEqual(Array.from(first), [7, 7, 7, 7, 7, 7, 7, 7]);
	await disk.write(60, new Uint8Array([0x55, 0x66]));
	const tail = await disk.read(60, 4);
	assert.deepEqual(Array.from(tail), [0x55, 0x66, 0, 0]);
});
