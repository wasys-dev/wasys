import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	getBackend,
	registerBackend,
	setGlobalAssetConfig,
	unregisterBackend,
} from "../src/core-entry.ts";
import { createKernel as createUnkernelNode } from "../src/unkernel-node.ts";
import { createKernel } from "../src/node.ts";
import { buildKernelOptionsFromCli, parseCliArgs } from "../src/cli.ts";

// Minimal valid Wasm module: (module)
const MINIMAL_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

test("wasys registers 'wasys' backend in @wasys-dev/core and routes createKernel", async () => {
	const adapter = getBackend("wasys");
	assert.ok(adapter, "wasys backend should auto-register on import");
	assert.ok(adapter.capabilities?.arches.includes("x86_64"));
	assert.ok(adapter.capabilities?.arches.includes("arm64"));
	assert.ok(adapter.capabilities?.arches.includes("riscv64"));

	// On-demand asset resolution via createKernel() AND via getBackend("wasys") directly
	const vm = await createKernel({
		assets: {
			assets: {
				"wasys-kernel": MINIMAL_WASM,
			},
		},
	});
	assert.ok(vm.cmdline !== undefined);

	const vmViaAdapter = (await adapter.createKernel(undefined, {
		assets: {
			assets: {
				"wasys-kernel": MINIMAL_WASM,
			},
		},
	})) as { cmdline: string };
	assert.ok(vmViaAdapter.cmdline !== undefined);

	// Unkernel subpath exports the same pure-MIT backend-routed API
	const vmCompat = await createUnkernelNode({
		assets: {
			assets: {
				"wasys-kernel": MINIMAL_WASM,
			},
		},
	});
	assert.ok(vmCompat.cmdline !== undefined);
});

test("createKernel({ backend: 'unkernel' }) and WASYS_BACKEND=unkernel delegate to registered backend", async () => {
	const calls: unknown[] = [];
	registerBackend({
		name: "unkernel",
		capabilities: { arches: ["arm64"], aot: false },
		async createKernel(_platform, opts) {
			calls.push(opts);
			return { delegated: true, opts };
		},
	});

	try {
		const res1 = (await createKernel({ backend: "unkernel", memoryMiB: 512 })) as unknown as {
			delegated: boolean;
			opts: { memoryMiB?: number };
		};
		assert.equal(res1.delegated, true);
		assert.equal(res1.opts.memoryMiB, 512);

		const prev = process.env.WASYS_BACKEND;
		process.env.WASYS_BACKEND = "unkernel";
		try {
			const res2 = (await createKernel({ memoryMiB: 1024 })) as unknown as {
				delegated: boolean;
				opts: { memoryMiB?: number };
			};
			assert.equal(res2.delegated, true);
			assert.equal(res2.opts.memoryMiB, 1024);
		} finally {
			if (prev === undefined) delete process.env.WASYS_BACKEND;
			else process.env.WASYS_BACKEND = prev;
		}
		assert.equal(calls.length, 2);
	} finally {
		unregisterBackend("unkernel");
	}
});

test("CLI --backend, --asset-base-url, and --offline parse and wire into kernel options", () => {
	const parsed = parseCliArgs([
		"--backend",
		"unkernel",
		"--asset-base-url=https://mirror.example.org/wasys/",
		"--offline",
		"--",
		"uname",
		"-a",
	]);
	assert.equal(parsed.backend, "unkernel");
	assert.equal(parsed.assetBaseUrl, "https://mirror.example.org/wasys/");
	assert.equal(parsed.offline, true);

	const built = buildKernelOptionsFromCli(parsed);
	assert.equal(built.backend, "unkernel");
	assert.equal(built.assets?.baseUrl, "https://mirror.example.org/wasys/");
	assert.equal(built.assets?.offline, true);
});

test("setGlobalAssetConfig({ baseUrl }) auto-resolves wasys-kernel when opts.assets is omitted", async () => {
	const tmpCache = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-global-assets-"));
	const prevFetch = globalThis.fetch;
	const fetchedUrls: string[] = [];
	globalThis.fetch = (async (input: URL | RequestInfo) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		fetchedUrls.push(url);
		return new Response(MINIMAL_WASM, { status: 200 });
	}) as typeof globalThis.fetch;

	setGlobalAssetConfig({
		baseUrl: "https://assets.example.invalid/wasys",
		cacheDir: tmpCache,
		verifySha256: false,
	});
	try {
		const vm = await createKernel();
		assert.ok(vm.cmdline !== undefined);
		assert.equal(fetchedUrls.length, 1);
		assert.equal(fetchedUrls[0], "https://assets.example.invalid/wasys/vmlinux.wasm");
	} finally {
		globalThis.fetch = prevFetch;
		setGlobalAssetConfig({ baseUrl: undefined, cacheDir: undefined, verifySha256: undefined });
		await fsp.rm(tmpCache, { recursive: true, force: true });
	}
});
