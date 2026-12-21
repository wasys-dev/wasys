// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { adaptDiskToBlockDeviceStorage as adapt } from "../src/core/runtime-adapter.ts";

test("memory disk snapshots caller bytes, zero fills and respects read-only", async () => {
	const data = new Uint8Array([1, 2, 3]);
	const disk = adapt({ kind: "memory", data, sizeBytes: 512, readOnly: true });
	assert.equal(disk.capacity, 512);
	assert.equal(disk.write, undefined);
	assert.equal(adapt(disk), disk);
	data.fill(9);
	const out = new Uint8Array(5);
	assert.equal(await disk.read(0, out), 5);
	assert.deepEqual([...out], [1, 2, 3, 0, 0]);
	await disk.close?.();
	await disk.close?.();
	assert.throws(() => disk.read(0, out), /closed/);
});

test("memory disk limits I/O and stats to the bytes transferred", async () => {
	const deltas: unknown[] = [];
	const data = new Uint8Array(512);
	const disk = adapt({ kind: "memory", data }, d => deltas.push(d));
	assert.equal(await disk.write!(510, new Uint8Array([7, 8, 9])), 2);
	const out = new Uint8Array(3).fill(99);
	assert.equal(await disk.read(510, out), 2);
	assert.deepEqual([...out], [7, 8, 99]);
	assert.equal(data[510], 0);
	assert.equal(await disk.read(512, out), 0);
	assert.equal(await disk.write!(513, out), 0);
	assert.throws(() => disk.read(-1, out), RangeError);
	assert.throws(() => disk.write!(1.5, out), RangeError);
	assert.deepEqual(deltas, [{ writes: 1, bytesWritten: 2 }, { reads: 1, bytesRead: 2 }]);
});

test("memory specs reject malformed capacity and oversized images before boot", () => {
	for (const sizeBytes of [NaN, -512, 1, 512.1, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
		assert.throws(() => adapt({ kind: "memory", sizeBytes }), RangeError);
	}
	assert.throws(() => adapt({ kind: "memory", data: new Uint8Array(513), sizeBytes: 512 }), /exceeds/);
	assert.throws(() => adapt({ kind: "memory", data: [1] }), TypeError);
	assert.equal(adapt({ kind: "memory" }).capacity, 1024 * 1024);
});
