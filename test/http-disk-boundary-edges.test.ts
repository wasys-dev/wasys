import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { CowDisk, HttpRangeBlockDevice, MemoryOverlayStore, createSnapshot, deserializeSnapshot, openHttpDisk, serializeSnapshot } from "../src/core/index.ts";

test("HttpRangeBlockDevice bounds: zero-length reads, offset>=size, and last-byte reads", async () => {
	const image = new Uint8Array(64).map((_, i) => i);
	let requests = 0;
	const server = http.createServer((req, res) => {
		requests++;
		const range = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ""));
		if (!range) {
			res.writeHead(400);
			res.end();
			return;
		}
		const start = Number(range[1]);
		const end = Number(range[2]);
		if (start > end || start >= image.length) {
			res.writeHead(416, { "content-range": `bytes */${image.length}` });
			res.end();
			return;
		}
		res.writeHead(206, { "content-length": String(end - start + 1) });
		res.end(Buffer.from(image.subarray(start, end + 1)));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const addr = server.address() as { port: number };
	const url = `http://127.0.0.1:${addr.port}/disk.img`;
	try {
		const dev = new HttpRangeBlockDevice(url, 64);
		// zero-length read is a local no-op (no HTTP request)
		assert.deepEqual(await dev.read(10, 0), new Uint8Array(0));
		assert.equal(requests, 0);
		// offset at/after EOF now throws a clean RangeError (was: inverted Range header -> 416)
		await assert.rejects(() => dev.read(64, 1), RangeError);
		await assert.rejects(() => dev.read(100, 4), RangeError);
		await assert.rejects(() => dev.read(-1, 4), RangeError);
		assert.equal(requests, 0, "out-of-bounds reads must not hit the network");
		// last byte reads fine
		const tail = await dev.read(63, 1);
		assert.deepEqual(new Uint8Array(tail), new Uint8Array([63]));
	} finally {
		await new Promise<void>((r) => server.close(() => r()));
	}
});

test("HttpRangeBlockDevice: 200 (Range ignored) slices the correct window; truncated 200 is an error", async () => {
	const image = new Uint8Array(128).map((_, i) => (i * 3) & 0xff);
	// Server that ignores Range and always returns the whole body
	const full = http.createServer((req, res) => {
		res.writeHead(200, { "content-length": String(image.length) });
		res.end(Buffer.from(image));
	});
	await new Promise<void>((r) => full.listen(0, "127.0.0.1", r));
	const fullUrl = `http://127.0.0.1:${(full.address() as { port: number }).port}/d.img`;
	try {
		const dev = new HttpRangeBlockDevice(fullUrl, 128);
		const win = await dev.read(50, 16);
		assert.deepEqual(new Uint8Array(win), new Uint8Array(image.subarray(50, 66)), "200 body must be sliced at the requested offset");
	} finally {
		await new Promise<void>((r) => full.close(() => r()));
	}

	// Server that ignores Range AND truncates the body: must error, not return wrong-offset bytes
	const short = http.createServer((req, res) => {
		res.writeHead(200, { "content-length": "4" });
		res.end(Buffer.from(image.subarray(0, 4)));
	});
	await new Promise<void>((r) => short.listen(0, "127.0.0.1", r));
	const shortUrl = `http://127.0.0.1:${(short.address() as { port: number }).port}/d.img`;
	try {
		const dev = new HttpRangeBlockDevice(shortUrl, 128);
		const errors: unknown[] = [];
		const devLogged = new HttpRangeBlockDevice(shortUrl, 128, { onError: (e) => errors.push(e) });
		await assert.rejects(() => dev.read(50, 16), /truncated body/);
		await assert.rejects(() => devLogged.read(50, 16), /truncated body/);
		assert.equal(errors.length, 1, "onError must observe the failure");
	} finally {
		await new Promise<void>((r) => short.close(() => r()));
	}
});

test("openHttpDisk over a Range-ignoring server reads correct data end to end", async () => {
	const image = new Uint8Array(96 * 1024).map((_, i) => (i * 11 + 5) & 0xff);
	const server = http.createServer((req, res) => {
		if (req.method === "HEAD") {
			res.writeHead(200, { "content-length": String(image.length) });
			res.end();
			return;
		}
		// ignore Range: serve the whole image with 200
		res.writeHead(200, { "content-length": String(image.length) });
		res.end(Buffer.from(image));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/d.img`;
	try {
		const disk = await openHttpDisk(url, { chunkSize: 16 * 1024 });
		const mid = await disk.read(48 * 1024 + 7, 100);
		assert.deepEqual(new Uint8Array(mid), new Uint8Array(image.subarray(48 * 1024 + 7, 48 * 1024 + 107)));
		assert.equal(disk.sizeBytes, image.length);
	} finally {
		await new Promise<void>((r) => server.close(() => r()));
	}
});

test("CowDisk zero-length read/write are no-ops and last-byte writes stay in bounds", async () => {
	const base = new Uint8Array(512).map((_, i) => i & 0xff);
	const cow = new CowDisk(
		{ sectorSize: 512, sizeBytes: 512, read: (o, l) => base.subarray(o, o + l) },
		{ chunkSize: 128 },
	);
	assert.deepEqual(await cow.read(0, 0), new Uint8Array(0));
	await cow.write(512, new Uint8Array(0)); // zero-length write at EOF: no-op, in bounds
	const last = await cow.read(511, 1);
	assert.deepEqual(new Uint8Array(last), new Uint8Array([255]));
	await cow.write(511, new Uint8Array([0xaa]));
	assert.deepEqual(new Uint8Array(await cow.read(511, 1)), new Uint8Array([0xaa]));
	// boundary-spanning read of exactly the final partial chunk
	const partial = await cow.read(384, 128); // last chunk (128 bytes exactly)
	assert.equal(partial.byteLength, 128);
	// zero-length read at exactly EOF is allowed by the bounds check (offset+0 == size)
	assert.deepEqual(await cow.read(512, 0), new Uint8Array(0));
	// empty overlay stays empty after zero-length writes
	assert.equal(cow.stats().overlayWrites, 1, "only the real last-byte write lands in the overlay");
});

test("snapshot round-trips zero-chunk snapshots, empty fsFiles, and a chunk at the last index", async () => {
	const snap = await createSnapshot({ cmdline: "quiet" });
	assert.deepEqual(snap.overlayChunks, []);
	const bytes = serializeSnapshot(snap);
	const restored = deserializeSnapshot(bytes);
	assert.deepEqual(restored.overlayChunks, []);
	assert.equal(restored.fsFiles, undefined);
	assert.equal(restored.cmdline, "quiet");
	// a snapshot whose only chunk is zero-length still round-trips
	const withEmpty = await createSnapshot({ overlay: (() => {
		const o = new MemoryOverlayStore();
		o.setChunk(0, new Uint8Array(0));
		return o;
	})() });
	const rt = deserializeSnapshot(serializeSnapshot(withEmpty));
	assert.deepEqual(rt.overlayChunks, [{ index: 0, data: new Uint8Array(0) }]);
});
