import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { AssetError, AssetResolver, DEFAULT_ASSET_MANIFEST } from "../src/assets.ts";

const MINIMAL_WASM = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]); // \0asm v1

test("the default kernel pin rejects an altered mirror and allows an explicit trusted manifest", async () => {
	const pin = "3b6d422e2aa917d2283855ab4132d532773d1d31d22004650078700d326d2f02";
	assert.equal(DEFAULT_ASSET_MANIFEST["wasys-kernel"].sha256, pin);
	const fetch = (async () => new Response(MINIMAL_WASM)) as typeof globalThis.fetch;
	const resolver = new AssetResolver({ baseUrl: "https://mirror.example.test/v1", fetch });
	await assert.rejects(() => resolver.resolveBytes("wasys-kernel"),
		(err: unknown) => err instanceof AssetError && err.code === "checksum");
	const sha256 = createHash("sha256").update(MINIMAL_WASM).digest("hex");
	const custom = new AssetResolver({
		baseUrl: "https://mirror.example.test/v2", fetch,
		manifest: { "wasys-kernel": { sha256, filename: "custom.wasm" } },
	});
	assert.equal(custom.resolveUrl("wasys-kernel"), "https://mirror.example.test/v2/custom.wasm");
	assert.equal((await custom.resolveBytes("wasys-kernel")).sha256, sha256);
});

function controllerFetch(body: () => Response | Promise<Response>) {
	let controller!: AbortController;
	const fetchImpl = (async (_url: unknown, init?: { signal?: AbortSignal }) => {
		controller = new AbortController();
		if (init?.signal) {
			init.signal.addEventListener("abort", () => controller.abort(init.signal?.reason), { once: true });
		}
		return body();
	}) as typeof fetch;
	return { fetchImpl, getController: () => controller };
}

test("abort during a remote asset download rejects with AssetError('aborted'), not a raw AbortError", async () => {
	const ac = new AbortController();
	const abortErr = new Error("The operation was aborted");
	abortErr.name = "AbortError";
	const resolver = new AssetResolver({
		baseUrl: "https://assets.example.test/v1",
		fetch: (async () => {
			ac.abort(); // abort fires while the fetch is in flight
			throw abortErr;
		}) as typeof fetch,
		verifySha256: false,
		signal: ac.signal,
	});
	await assert.rejects(
		() => resolver.resolveBytes("virgl-wasm"),
		(err: unknown) => {
			assert.ok(err instanceof AssetError, `expected AssetError, got ${err}`);
			assert.equal((err as AssetError).code, "aborted");
			return true;
		},
	);
});

test("network failure during fetch rejects with AssetError('download') carrying the cause", async () => {
	const cause = new Error("ECONNRESET");
	const resolver = new AssetResolver({
		baseUrl: "https://assets.example.test/v1",
		fetch: (async () => {
			throw cause;
		}) as typeof fetch,
	});
	await assert.rejects(
		() => resolver.resolveBytes("naga-wasm"),
		(err: unknown) => {
			assert.ok(err instanceof AssetError);
			assert.equal((err as AssetError).code, "download");
			assert.ok(String((err as AssetError).message).includes("ECONNRESET"));
			assert.equal((err as AssetError).cause, cause);
			return true;
		},
	);
});

test("a successful download whose body read fails mid-stream rejects with AssetError('download')", async () => {
	const resolver = new AssetResolver({
		baseUrl: "https://assets.example.test/v1",
		fetch: (async () => new Response(new ReadableStream({ start(c) { c.error(new Error("stream broken")); } }), { status: 200 })) as typeof fetch,
	});
	await assert.rejects(
		() => resolver.resolveBytes("virgl-js"),
		(err: unknown) => {
			assert.ok(err instanceof AssetError);
			assert.equal((err as AssetError).code, "download");
			assert.ok(String((err as AssetError).message).includes("stream broken"));
			return true;
		},
	);
});

test("baseUrl trailing-slash normalization covers bare hosts, deep paths, and trailing slashes", () => {
	for (const base of ["https://h.test", "https://h.test/a/b", "https://h.test/a/b/", "https://h.test/"]) {
		const r = new AssetResolver({ baseUrl: base });
		for (const desc of r.describeAssets()) {
			const url = new URL(desc.resolvedUrl);
			assert.equal(`${url.protocol}//${url.host}${url.pathname.replace(/[^/]*$/, "")}`, base.endsWith("/") ? base : `${base}/`);
		}
	}
	// double slashes are not introduced
	const r = new AssetResolver({ baseUrl: "https://h.test/x/" });
	assert.equal(r.resolveUrl("wasys-kernel"), "https://h.test/x/vmlinux.wasm");
});

test("default CDN fallback applies only when no custom baseUrl is configured", () => {
	const plain = new AssetResolver();
	assert.equal(plain.resolveUrl("unkernel-kernel"), DEFAULT_ASSET_MANIFEST["unkernel-kernel"].cdnUrl);
	const custom = new AssetResolver({ baseUrl: "https://self.test/m/" });
	assert.notEqual(custom.resolveUrl("unkernel-kernel"), DEFAULT_ASSET_MANIFEST["unkernel-kernel"].cdnUrl);
	assert.equal(custom.resolveUrl("unkernel-kernel"), "https://self.test/m/unkernel.wasm");
});

test("the asset manifest is arch-agnostic: one kernel asset serves every guest arch (x86_64 default, arm64)", () => {
	// The GPL kernel/renderer assets are architecture-independent (the kernel
	// itself boots all guest arches), so URL resolution must not vary by arch.
	const r = new AssetResolver({ baseUrl: "https://h.test/v1" });
	const x64 = r.resolveUrl("wasys-kernel");
	assert.equal(x64, r.resolveUrl("wasys-kernel"));
	assert.ok(!x64.includes("arm64") && !x64.includes("x86_64"), "asset URLs must not embed a guest arch");
	assert.equal(r.getDescriptor("wasys-kernel").filename, "vmlinux.wasm");
});

test("cache round-trip: downloaded bytes are written under a manifest-bound key and re-served without fetch", async () => {
	const store = new Map<string, Uint8Array>();
	let fetches = 0;
	const bytes = new Uint8Array([1, 2, 3]);
	const resolver = new AssetResolver({
		baseUrl: "https://assets.example.test/v1",
		verifySha256: false,
		readCache: async (key) => store.get(key),
		writeCache: async (key, data) => store.set(key, data),
		fetch: (async () => {
			fetches++;
			return new Response(bytes.buffer, { status: 200 });
		}) as typeof fetch,
	});
	const first = await resolver.resolveBytes("wasys-kernel");
	assert.equal(first.source, "remote");
	assert.equal(fetches, 1);
	const second = await resolver.resolveBytes("wasys-kernel");
	assert.equal(second.source, "cache");
	assert.equal(fetches, 1, "second resolution must be served from the cache");
	assert.deepEqual(new Uint8Array(second.bytes), bytes);
});

test("a corrupted cache entry is rejected by checksum verification, then bypassed for a fresh download", async () => {
	const { createHash } = await import("node:crypto");
	const good = new Uint8Array([5, 6, 7, 8]);
	const sha = createHash("sha256").update(good).digest("hex");
	let fetches = 0;
	const store = new Map<string, Uint8Array>();
	const resolver = new AssetResolver({
		baseUrl: "https://assets.example.test/v1",
		verifySha256: true,
		manifest: { "wasys-kernel": { sha256: sha } },
		readCache: async () => new Uint8Array([1, 1, 1]), // corrupt payload for any key
		writeCache: async (key, data) => store.set(key, data),
		fetch: (async () => {
			fetches++;
			return new Response(good.buffer, { status: 200 });
		}) as typeof fetch,
	});
	const res = await resolver.resolveBytes("wasys-kernel");
	assert.equal(res.source, "remote", "corrupt cache must fall through to a fresh download");
	assert.equal(fetches, 1);
	assert.deepEqual(new Uint8Array(res.bytes), good);
});
