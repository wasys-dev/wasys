import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import {
	CowDisk,
	MemoryOverlayStore,
	openDataDisk,
	openDistroDisk,
	openHttpDisk,
} from "../src/core/index.ts";
import { fetchDistro } from "../src/node.ts";
import { IdbStore } from "../src/web.ts";

test("CowDisk handles cross-chunk reads/writes without mutating base and resets cleanly", async () => {
	const baseBytes = new Uint8Array(1024);
	for (let i = 0; i < baseBytes.length; i++) {
		baseBytes[i] = i & 0xff;
	}
	const baseSnapshot = new Uint8Array(baseBytes);
	const overlay = new MemoryOverlayStore();
	const cow = new CowDisk(
		{
			sectorSize: 512,
			sizeBytes: baseBytes.length,
			readOnly: true,
			read: (offset, length) => baseBytes.subarray(offset, offset + length),
		},
		{ chunkSize: 128, maxCacheChunks: 4, overlay },
	);

	// Unaligned read spanning chunk 0 and chunk 1
	const initial = await cow.read(120, 16);
	assert.deepEqual(initial, baseSnapshot.subarray(120, 136));

	// Unaligned write spanning chunk 0 and chunk 1
	const patch = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x11, 0x22, 0x33, 0x44]);
	await cow.write(124, patch);
	const afterWrite = await cow.read(120, 18);
	assert.deepEqual(afterWrite.subarray(0, 4), baseSnapshot.subarray(120, 124));
	assert.deepEqual(afterWrite.subarray(4, 14), patch);
	assert.deepEqual(afterWrite.subarray(14, 18), baseSnapshot.subarray(134, 138));
	assert.deepEqual(baseBytes, baseSnapshot);
	assert.equal(overlay.listChunks().length, 2);

	// Reset wipes overlay and restores original base data
	await cow.reset();
	const afterReset = await cow.read(120, 18);
	assert.deepEqual(afterReset, baseSnapshot.subarray(120, 138));
	assert.equal(overlay.listChunks().length, 0);
});

test("openHttpDisk & openDistroDisk stream via HTTP Range with Content-Range size probe and LRU cache", async () => {
	const image = new Uint8Array(200 * 1024);
	for (let i = 0; i < image.length; i++) {
		image[i] = (i * 7 + 3) & 0xff;
	}
	let rangeRequests = 0;
	const server = http.createServer((req, res) => {
		if (req.method === "HEAD") {
			// Omit Content-Length to exercise Range: bytes=0-0 Content-Range probe
			res.writeHead(200, { "Accept-Ranges": "bytes" });
			res.end();
			return;
		}
		const range = req.headers.range;
		if (range) {
			rangeRequests++;
			const match = /^bytes=(\d+)-(\d+)$/.exec(range);
			assert.ok(match, `unexpected range header ${range}`);
			const start = Number(match[1]);
			const end = Math.min(image.length - 1, Number(match[2]));
			const slice = image.subarray(start, end + 1);
			res.writeHead(206, {
				"Content-Range": `bytes ${start}-${end}/${image.length}`,
				"Content-Length": String(slice.byteLength),
			});
			res.end(slice);
			return;
		}
		res.writeHead(200, { "Content-Length": String(image.length) });
		res.end(image);
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const url = `http://127.0.0.1:${addr.port}/alpine-arm64.erofs`;

	try {
		const distroDisk = await openDistroDisk(url, { chunkSize: 32768 });
		assert.equal(distroDisk.sizeBytes, image.length);
		assert.equal(distroDisk.readOnly, true);
		await assert.rejects(() => distroDisk.write(0, new Uint8Array([1])), /EROFS/);

		const first = await distroDisk.read(30000, 8192);
		assert.deepEqual(first, image.subarray(30000, 38192));
		const reqsAfterFirst = rangeRequests;

		// Repeat read inside the same cached chunks should hit LRU cache with zero HTTP fetches
		const second = await distroDisk.read(31000, 2048);
		assert.deepEqual(second, image.subarray(31000, 33048));
		assert.equal(rangeRequests, reqsAfterFirst);
		assert.ok(distroDisk.stats().cacheHits >= 1);

		const rwDisk = await openHttpDisk(url, { chunkSize: 32768 });
		await rwDisk.write(10, new Uint8Array([9, 8, 7]));
		assert.deepEqual(await rwDisk.read(10, 3), new Uint8Array([9, 8, 7]));
	} finally {
		await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
	}
});

test("openDataDisk, IdbStore fallback, and fetchDistro URL/unoci mode", async () => {
	const dataDisk = openDataDisk({ sizeBytes: 4096 });
	await dataDisk.write(512, new Uint8Array([1, 2, 3, 4]));
	assert.deepEqual(await dataDisk.read(512, 4), new Uint8Array([1, 2, 3, 4]));

	const idb = new IdbStore("wasys-test-db");
	await idb.setChunk(0, new Uint8Array([42, 43]));
	assert.deepEqual(await idb.getChunk(0), new Uint8Array([42, 43]));
	await idb.clear();
	assert.equal(await idb.getChunk(0), undefined);

	const unociImg = await fetchDistro("alpine", {
		arch: "arm64",
		baseUrl: "https://unoci.example.dev/images/",
	});
	assert.equal(unociImg.arch, "arm64");
	assert.equal(unociImg.path, "https://unoci.example.dev/images/alpine-arm64.erofs");
});
