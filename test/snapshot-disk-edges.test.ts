import assert from "node:assert/strict";
import test from "node:test";

import { CowDisk, MemoryOverlayStore, createSnapshot, deserializeSnapshot, restoreSnapshot, serializeSnapshot } from "../src/core/index.ts";
import type { VmSnapshot } from "../src/core/index.ts";

// ---- snapshot serialization error paths ----

function validSnapshot(): VmSnapshot {
	return {
		version: 1,
		createdAt: "2026-01-01T00:00:00.000Z",
		arch: "x86_64",
		memoryMiB: 256,
		cmdline: "console=hvc0",
		overlayChunks: [{ index: 3, data: new Uint8Array([1, 2, 3, 4]) }],
		fsFiles: { "/etc/motd": new Uint8Array([0x68, 0x69]) },
		metadata: { cpus: 2 },
	};
}

test("deserializeSnapshot rejects truncated headers with a clean error", () => {
	assert.throws(() => deserializeSnapshot(new Uint8Array(11)), /truncated header/);
	assert.throws(() => deserializeSnapshot(new Uint8Array(0)), /truncated header/);
});

test("deserializeSnapshot rejects bad magic", () => {
	const bytes = serializeSnapshot(validSnapshot());
	const corrupt = new Uint8Array(bytes);
	corrupt[0] = 0x00;
	assert.throws(() => deserializeSnapshot(corrupt), /bad magic/);
});

test("deserializeSnapshot rejects unknown snapshot versions", () => {
	const bytes = serializeSnapshot(validSnapshot());
	const corrupt = new Uint8Array(bytes);
	new DataView(corrupt.buffer).setUint32(4, 999, true);
	assert.throws(() => deserializeSnapshot(corrupt), /Unsupported snapshot version: 999/);
});

test("deserializeSnapshot rejects a header length that exceeds the buffer and truncated payloads", () => {
	const bytes = serializeSnapshot(validSnapshot());

	// Header length field larger than the whole buffer
	const badLen = new Uint8Array(bytes);
	new DataView(badLen.buffer).setUint32(8, 0xffff_ffff, true);
	assert.throws(() => deserializeSnapshot(badLen), /header exceeds buffer/);

	// Chunk payload cut short
	const cutChunk = bytes.subarray(0, bytes.byteLength - 3);
	assert.throws(() => deserializeSnapshot(cutChunk), /payload truncated/);

	// File payload cut short
	const snap = validSnapshot();
	snap.overlayChunks = [];
	const filesOnly = serializeSnapshot(snap);
	assert.throws(() => deserializeSnapshot(filesOnly.subarray(0, filesOnly.byteLength - 1)), /file payload truncated/);
});

test("deserializeSnapshot reports corrupt header JSON as 'Invalid snapshot' instead of a raw SyntaxError", () => {
	const bytes = serializeSnapshot(validSnapshot());
	// Locate the JSON header region (12..12+headerLen) and scramble it
	const headerLen = new DataView(bytes.buffer, bytes.byteOffset).getUint32(8, true);
	const corrupt = new Uint8Array(bytes);
	for (let i = 0; i < headerLen; i++) corrupt[12 + i] = 0x7f;
	assert.throws(() => deserializeSnapshot(corrupt), /Invalid snapshot: corrupt header JSON/);
});

test("deserializeSnapshot rejects headers missing the chunk/file tables", () => {
	const bytes = serializeSnapshot(validSnapshot());
	const headerLen = new DataView(bytes.buffer, bytes.byteOffset).getUint32(8, true);
	const headerJson = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + headerLen))) as Record<string, unknown>;
	delete headerJson.chunks;
	delete headerJson.files;
	const rebuilt = new Uint8Array(12 + JSON.stringify(headerJson).length);
	const dv = new DataView(rebuilt.buffer);
	rebuilt.set(bytes.subarray(0, 4), 0); // magic
	dv.setUint32(4, 1, true);
	dv.setUint32(8, JSON.stringify(headerJson).length, true);
	rebuilt.set(new TextEncoder().encode(JSON.stringify(headerJson)), 12);
	assert.throws(() => deserializeSnapshot(rebuilt), /header missing chunk\/file tables/);
});

test("snapshot serialize/deserialize round-trips chunks, files, and metadata", () => {
	const snap = validSnapshot();
	const restored = deserializeSnapshot(serializeSnapshot(snap));
	assert.equal(restored.version, 1);
	assert.equal(restored.arch, "x86_64");
	assert.equal(restored.memoryMiB, 256);
	assert.equal(restored.cmdline, "console=hvc0");
	assert.deepEqual(restored.overlayChunks[0], { index: 3, data: new Uint8Array([1, 2, 3, 4]) });
	assert.deepEqual(restored.fsFiles?.["/etc/motd"], new Uint8Array([0x68, 0x69]));
	assert.deepEqual(restored.metadata, { cpus: 2 });
	// A DataView-backed subarray (non-zero byteOffset) must deserialize correctly too.
	const whole = serializeSnapshot(snap);
	const padded = new Uint8Array(whole.byteLength + 4);
	padded.set(whole, 4);
	const fromView = deserializeSnapshot(new Uint8Array(padded.buffer, 4, whole.byteLength));
	assert.deepEqual(fromView.overlayChunks, restored.overlayChunks);
	assert.deepEqual(fromView.fsFiles?.["/etc/motd"], new Uint8Array([0x68, 0x69]));
});

test("restoreSnapshot replaces all prior overlay chunks (clear-then-set semantics)", async () => {
	const target = new MemoryOverlayStore();
	target.setChunk(9, new Uint8Array([9]));
	target.setChunk(10, new Uint8Array([9, 9]));
	const snap = await createSnapshot({ overlay: (() => {
		const src = new MemoryOverlayStore();
		src.setChunk(1, new Uint8Array([1]));
		return src;
	})() });
	await restoreSnapshot(snap, target);
	assert.deepEqual(target.listChunks(), [1]);
	assert.deepEqual(target.getChunk(1), new Uint8Array([1]));
});

test("createSnapshot defaults arch to x86_64 and deep-copies chunk/file bytes", async () => {
	const chunk = new Uint8Array([7]);
	const file = new Uint8Array([8]);
	const snap = await createSnapshot({ overlay: (() => {
		const src = new MemoryOverlayStore();
		src.setChunk(0, chunk);
		return src;
	})(), fsFiles: { "/a": file } });
	assert.equal(snap.arch, "x86_64");
	chunk[0] = 0xff;
	file[0] = 0xff;
	assert.deepEqual(snap.overlayChunks[0]!.data, new Uint8Array([7]), "chunk bytes must be copied at snapshot time");
	assert.deepEqual(snap.fsFiles?.["/a"], new Uint8Array([8]), "file bytes must be copied at snapshot time");
});

// ---- CowDisk edge cases ----

function baseDevice(bytes: Uint8Array) {
	return {
		sectorSize: 512,
		sizeBytes: bytes.length,
		read: (offset: number, length: number) => bytes.subarray(offset, offset + length),
	};
}

test("CowDisk writes into the final partial chunk without crossing the disk end", async () => {
	const baseBytes = new Uint8Array(1000); // not chunk-aligned: last chunk is 232 bytes at chunkSize 256
	for (let i = 0; i < baseBytes.length; i++) baseBytes[i] = i & 0xff;
	const baseSnapshot = new Uint8Array(baseBytes);
	const cow = new CowDisk(baseDevice(baseBytes), { chunkSize: 256 });
	await cow.write(984, new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
	const tail = await cow.read(980, 20);
	assert.deepEqual(new Uint8Array(tail.subarray(0, 4)), new Uint8Array(baseSnapshot.subarray(980, 984)));
	assert.deepEqual(new Uint8Array(tail.subarray(4, 8)), new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
	assert.deepEqual(new Uint8Array(tail.subarray(8)), new Uint8Array(baseSnapshot.subarray(988, 1000)));
	// exactly full-disk write split across aligned + partial chunks
	await cow.write(0, new Uint8Array(1000).fill(0x5a));
	assert.deepEqual(await cow.read(0, 1000), new Uint8Array(1000).fill(0x5a));
});

test("CowDisk rejects out-of-bounds reads/writes and read-only writes", async () => {
	const cow = new CowDisk(baseDevice(new Uint8Array(512)), { chunkSize: 256 });
	await assert.rejects(() => cow.read(500, 100), /out of bounds/);
	await assert.rejects(() => cow.read(-1, 4), /out of bounds/);
	await assert.rejects(() => cow.write(500, new Uint8Array(100)), /out of bounds/);
	const ro = new CowDisk(baseDevice(new Uint8Array(512)), { readOnly: true });
	await assert.rejects(() => ro.write(0, new Uint8Array([1])), /EROFS/);
});

test("CowDisk overlay stores defensive copies: mutating a read-back buffer does not corrupt the overlay", async () => {
	const overlay = new MemoryOverlayStore();
	const cow = new CowDisk(baseDevice(new Uint8Array(256)), { overlay });
	await cow.write(0, new Uint8Array([1, 2, 3]));
	const got = overlay.getChunk(0)!;
	assert.equal(got.byteLength, 256, "a partial write merges into a full chunk");
	got[0] = 0xff;
	const reread = overlay.getChunk(0)!;
	assert.deepEqual(new Uint8Array(reread.subarray(0, 3)), new Uint8Array([1, 2, 3]), "MemoryOverlayStore must copy on getChunk");
	const cached = await cow.read(0, 3);
	assert.deepEqual(new Uint8Array(cached), new Uint8Array([1, 2, 3]));
});

test("CowDisk close() is idempotent-safe when overlay/base lack close() and double-close does not throw", async () => {
	let baseCloses = 0;
	const cow = new CowDisk(
		{
			sectorSize: 512,
			sizeBytes: 256,
			read: (o, l) => new Uint8Array(l),
			close: () => {
				baseCloses++;
			},
		},
		{ overlay: new MemoryOverlayStore() },
	);
	await cow.write(0, new Uint8Array([1]));
	await cow.close();
	await cow.close(); // second close: overlay has no close(), base closes again (count 2 is acceptable; must not throw)
	assert.equal(baseCloses, 2);
	const stats = cow.stats();
	assert.equal(stats.cachedChunks, 0, "close() must clear the chunk cache");
});

test("CowDisk concurrent writes to distinct chunks all land in the overlay", async () => {
	const cow = new CowDisk(baseDevice(new Uint8Array(1024)), { chunkSize: 256 });
	await Promise.all([
		cow.write(0, new Uint8Array([0x01])),
		cow.write(256, new Uint8Array([0x02])),
		cow.write(512, new Uint8Array([0x03])),
	]);
	assert.deepEqual(await cow.read(0, 1), new Uint8Array([0x01]));
	assert.deepEqual(await cow.read(256, 1), new Uint8Array([0x02]));
	assert.deepEqual(await cow.read(512, 1), new Uint8Array([0x03]));
	assert.equal(cow.stats().overlayWrites, 3);
});
