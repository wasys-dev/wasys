import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
	AssetError,
	AssetResolver,
	DEFAULT_ASSET_MANIFEST,
	WASYS_CORE_REGISTRY_SYMBOL,
	clearCachedWasmModules,
	computeSha256Hex,
	getBackend,
	getCoreRegistry,
	getDefaultBackend,
	getGlobalAssetConfig,
	listBackends,
	registerBackend,
	resolveBackendName,
	setDefaultBackend,
	setGlobalAssetConfig,
	unregisterBackend,
} from "../src/index.ts";
import { createNodeAssetResolver } from "../src/node.ts";

// Minimal valid Wasm module: (module)
const MINIMAL_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

test("cross-bundle singleton registry & backend resolution precedence", async () => {
	const reg = getCoreRegistry();
	assert.equal(reg, (globalThis as Record<symbol, unknown>)[WASYS_CORE_REGISTRY_SYMBOL]);
	assert.equal(getDefaultBackend(), "wasys");

	const adapter = registerBackend({
		name: "test-backend",
		capabilities: { arches: ["arm64"], aot: false },
		async createKernel(_platform, opts) {
			return { opts };
		},
	});
	assert.equal(getBackend("test-backend"), adapter);
	assert.ok(listBackends().some((b) => b.name === "test-backend"));

	try {
		assert.equal(resolveBackendName("unkernel"), "unkernel");
		const prevEnv = process.env.WASYS_BACKEND;
		process.env.WASYS_BACKEND = "test-backend";
		try {
			assert.equal(resolveBackendName(), "test-backend");
			assert.equal(resolveBackendName("wasys"), "wasys");
		} finally {
			if (prevEnv === undefined) delete process.env.WASYS_BACKEND;
			else process.env.WASYS_BACKEND = prevEnv;
		}
		setDefaultBackend("unkernel");
		assert.equal(resolveBackendName(), "unkernel");
	} finally {
		setDefaultBackend("wasys");
		unregisterBackend("test-backend");
	}
});

test("AssetResolver 4-tier priority, custom baseUrl, SHA-256 verification & offline blocking", async () => {
	clearCachedWasmModules();
	const sha = await computeSha256Hex(MINIMAL_WASM);

	// 1. Explicit Uint8Array override + SHA-256 match
	const r1 = new AssetResolver({
		manifest: { "wasys-kernel": { sha256: sha } },
		assets: { "wasys-kernel": MINIMAL_WASM },
	});
	const res1 = await r1.resolveBytes("wasys-kernel");
	assert.equal(res1.source, "override");
	assert.equal(res1.sha256, sha);

	// 2. SHA-256 mismatch throws AssetError("checksum")
	const rBadSha = new AssetResolver({
		manifest: { "wasys-kernel": { sha256: "0".repeat(64) } },
		assets: { "wasys-kernel": MINIMAL_WASM },
	});
	await assert.rejects(
		() => rBadSha.resolveBytes("wasys-kernel"),
		(err: unknown) => err instanceof AssetError && err.code === "checksum",
	);

	// 3. Offline mode blocks remote fetch
	const rOffline = new AssetResolver({ offline: true });
	await assert.rejects(
		() => rOffline.resolveBytes("unkernel-kernel"),
		(err: unknown) => err instanceof AssetError && err.code === "offline",
	);

	// 4. Custom baseUrl + fetch + cache write/read
	const cache = new Map<string, Uint8Array>();
	const fetchedUrls: string[] = [];
	const rRemote = new AssetResolver({
		baseUrl: "https://assets.example.com/v1",
		manifest: { "unkernel-kernel": { sha256: sha } },
		fetch: async (url) => {
			fetchedUrls.push(String(url));
			return new Response(MINIMAL_WASM, { status: 200 });
		},
		readCache: async (k) => cache.get(k),
		writeCache: async (k, b) => {
			cache.set(k, b);
		},
	});
	assert.equal(rRemote.resolveUrl("unkernel-kernel"), "https://assets.example.com/v1/unkernel.wasm");
	const first = await rRemote.resolveBytes("unkernel-kernel");
	assert.equal(first.source, "remote");
	assert.equal(fetchedUrls.length, 1);

	const second = await rRemote.resolveBytes("unkernel-kernel");
	assert.equal(second.source, "cache");
	assert.equal(fetchedUrls.length, 1);

	// 5. Wasm compilation + global module cache
	const mod1 = await rRemote.resolveWasmModule("unkernel-kernel");
	const mod2 = await rRemote.resolveWasmModule("unkernel-kernel");
	assert.ok(mod1 instanceof WebAssembly.Module);
	assert.equal(mod1, mod2);

	// 6. Global asset config
	setGlobalAssetConfig({ baseUrl: "https://global.cdn.example/assets" });
	try {
		assert.equal(getGlobalAssetConfig().baseUrl, "https://global.cdn.example/assets");
		const rGlobal = new AssetResolver();
		assert.equal(rGlobal.resolveUrl("wasys-kernel"), "https://global.cdn.example/assets/vmlinux.wasm");
	} finally {
		setGlobalAssetConfig({ baseUrl: undefined });
	}
	assert.equal(DEFAULT_ASSET_MANIFEST["virgl-js"].license, "GPL-2.0-or-later");
});

test("createNodeAssetResolver disk cache & resolveDynamicEsm", async () => {
	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-core-test-"));
	try {
		const sha = await computeSha256Hex(MINIMAL_WASM);
		const modFile = path.join(tmpDir, "virgl.mjs");
		await fsp.writeFile(modFile, "export const VIRGL_MOCK = 42;\n");

		let hits = 0;
		const resolver = createNodeAssetResolver({
			cacheDir: path.join(tmpDir, "cache"),
			manifest: { "wasys-kernel": { sha256: sha } },
			fetch: async () => {
				hits++;
				return new Response(MINIMAL_WASM, { status: 200 });
			},
			resolveLocalPackage: async () => undefined,
		});

		const first = await resolver.resolveBytes("wasys-kernel");
		assert.equal(first.source, "remote");
		assert.equal(hits, 1);

		// Verify disk cache preserves .wasm extension instead of .bin
		const cachedFiles = await fsp.readdir(path.join(tmpDir, "cache"));
		assert.equal(cachedFiles.length, 1);
		assert.ok(cachedFiles[0]!.endsWith(".wasm"), `expected .wasm cache file, got ${cachedFiles[0]}`);

		const second = await resolver.resolveBytes("wasys-kernel");
		assert.equal(second.source, "cache");
		assert.equal(hits, 1);

		// Explicit baseUrl must NOT be shadowed by resolveLocalPackage
		let localProbeCalled = 0;
		let remoteOverrideCalled = 0;
		const rExplicitBase = new AssetResolver({
			baseUrl: "https://self-hosted.example/custom/",
			manifest: { "wasys-kernel": { sha256: sha } },
			resolveLocalPackage: async () => {
				localProbeCalled++;
				return MINIMAL_WASM;
			},
			fetch: async (url) => {
				remoteOverrideCalled++;
				assert.equal(String(url), "https://self-hosted.example/custom/vmlinux.wasm");
				return new Response(MINIMAL_WASM, { status: 200 });
			},
		});
		const resBase = await rExplicitBase.resolveBytes("wasys-kernel");
		assert.equal(resBase.source, "remote");
		assert.equal(localProbeCalled, 0);
		assert.equal(remoteOverrideCalled, 1);

		const esm = await resolver.resolveDynamicEsm<{ VIRGL_MOCK: number }>("virgl-js", pathToFileURL(modFile).href);
		assert.equal(esm.VIRGL_MOCK, 42);
	} finally {
		await fsp.rm(tmpDir, { recursive: true, force: true });
	}
});
