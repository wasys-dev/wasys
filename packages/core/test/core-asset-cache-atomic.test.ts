import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AssetError, AssetResolver } from "../src/assets.ts";
import { createNodeAssetResolver } from "../src/node.ts";

const remoteMock = (body: Uint8Array) =>
	(async () => new Response(body, { status: 200 })) as typeof fetch;

// ---- disk cache atomicity ----

test("a remote fetch via the node disk cache leaves one complete file and no temp leftovers", async () => {
	const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "wasys-assets-"));
	try {
		const resolver = createNodeAssetResolver({
			cacheDir,
			verifySha256: false,
			fetch: remoteMock(new Uint8Array([1, 2, 3, 4])),
		});
		const resolved = await resolver.resolveBytes("naga-wasm");
		assert.equal(resolved.source, "remote");
		const entries = fs.readdirSync(cacheDir);
		assert.ok(entries.length >= 1, "the cache file must exist");
		for (const entry of entries) {
			assert.ok(!entry.includes(".tmp-"), `no temp file may survive a completed write: ${entry}`);
			assert.ok(fs.statSync(path.join(cacheDir, entry)).isFile());
		}
		const cached = fs.readFileSync(path.join(cacheDir, entries[0]!));
		assert.deepEqual(Array.from(cached), [1, 2, 3, 4], "the cache file holds the complete bytes");
	} finally {
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test("a later resolver serves the same bytes from the disk cache without the network", async () => {
	const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "wasys-assets-"));
	try {
		const write = createNodeAssetResolver({
			cacheDir,
			verifySha256: false,
			fetch: remoteMock(new Uint8Array([9, 8, 7, 6])),
		});
		assert.equal((await write.resolveBytes("naga-wasm")).source, "remote");
		let served = 0;
		const read = createNodeAssetResolver({
			cacheDir,
			verifySha256: false,
			fetch: (async () => {
				served++;
				return new Response("nope", { status: 500 });
			}) as typeof fetch,
		});
		const resolved = await read.resolveBytes("naga-wasm");
		assert.equal(resolved.source, "cache");
		assert.deepEqual(Array.from(resolved.bytes), [9, 8, 7, 6]);
		assert.equal(served, 0);
	} finally {
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

// ---- manifest patch validation ----

test("corrupt manifest patches are rejected with a TypeError", () => {
	assert.throws(
		() => new AssetResolver({ manifest: { "wasys-kernel": { sha256: "abc123" } } }),
		(err: Error) => err instanceof TypeError && /sha256 must be 64 hex/.test(err.message),
	);
	assert.throws(
		() => new AssetResolver({ manifest: { "naga-wasm": { filename: "" } } }),
		(err: Error) => err instanceof TypeError && /filename must be a non-empty string/.test(err.message),
	);
	assert.throws(
		() => new AssetResolver({ manifest: { "virgl-js": { cdnUrl: 123 as unknown as string } } }),
		(err: Error) => err instanceof TypeError && /cdnUrl must be a non-empty string/.test(err.message),
	);
	// A valid patch still applies.
	const ok = new AssetResolver({ manifest: { "wasys-kernel": { sha256: "a".repeat(64), filename: "v2.wasm" } } });
	assert.equal(ok.getDescriptor("wasys-kernel").filename, "v2.wasm");
	assert.equal(ok.getDescriptor("wasys-kernel").sha256, "a".repeat(64));
});

// ---- resolveDynamicEsm error paths ----

test("resolveDynamicEsm maps import failures to an AssetError naming the asset", async () => {
	const resolver = new AssetResolver({ offline: true });
	await assert.rejects(
		() => resolver.resolveDynamicEsm("virgl-js", "https://cdn.example/virgl.mjs"),
		(err: AssetError) => err.code === "offline",
	);
	const net = new AssetResolver();
	await assert.rejects(
		() => net.resolveDynamicEsm("virgl-js", "./definitely-missing-module-xyz.mjs"),
		(err: AssetError) => err.code === "download" && /Dynamic ESM import of 'virgl-js'/.test(err.message),
	);
});
