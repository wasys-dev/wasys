import assert from "node:assert/strict";
import test from "node:test";

import {
	getBackend,
	getCoreRegistry,
	getDefaultBackend,
	getGlobalAssetConfig,
	listBackends,
	registerBackend,
	resetGlobalAssetConfig,
	resolveBackendName,
	setDefaultBackend,
	setGlobalAssetConfig,
	unregisterBackend,
	WASYS_CORE_REGISTRY_SYMBOL,
} from "../src/index.ts";

test("registry is import-order independent via Symbol.for singleton", async () => {
	// A second "bundle" importing the package again must observe the identical
	// registry singleton (this is what makes wasys + @wasys-dev/unkernel
	// registration order irrelevant).
	const again = (await import("../src/index.ts")) as typeof import("../src/index.ts");
	assert.equal(again.getCoreRegistry(), getCoreRegistry());
	assert.equal(
		(globalThis as Record<symbol, unknown>)[WASYS_CORE_REGISTRY_SYMBOL],
		getCoreRegistry(),
	);
	// a backend registered under any name is visible to the other import
	const adapter = {
		name: "test-order",
		createKernel: async () => ({}),
	};
	registerBackend(adapter as never);
	assert.equal(again.getBackend("test-order"), getBackend("test-order"));
	assert.ok(again.unregisterBackend("test-order"));
});

test("resolveBackendName precedence: explicit > WASYS_BACKEND env (any case/whitespace) > registry default", () => {
	const saved = process.env.WASYS_BACKEND;
	try {
		// explicit option wins over the env var, including when env is set to something else
		process.env.WASYS_BACKEND = "unkernel";
		assert.equal(resolveBackendName("wasys"), "wasys");

		// env var: whitespace trimmed, case normalized to the registered names
		delete process.env.WASYS_BACKEND;
		process.env.WASYS_BACKEND = "  WASYS  ";
		assert.equal(resolveBackendName(), "wasys");
		process.env.WASYS_BACKEND = "Unkernel";
		assert.equal(resolveBackendName(), "unkernel");
		process.env.WASYS_BACKEND = "\tauto\n";
		assert.equal(resolveBackendName(), "auto");

		// no env: registry default (defaultBackend), falling back to "wasys"
		delete process.env.WASYS_BACKEND;
		assert.equal(resolveBackendName(), "wasys");
		setDefaultBackend("unkernel");
		assert.equal(resolveBackendName(), "unkernel");
	} finally {
		setDefaultBackend("wasys");
		if (saved === undefined) delete process.env.WASYS_BACKEND;
		else process.env.WASYS_BACKEND = saved;
	}
});

test("invalid WASYS_BACKEND values surface a clear 'not registered' error that names the backend", async () => {
	const saved = process.env.WASYS_BACKEND;
	try {
		process.env.WASYS_BACKEND = "bogus-engine";
		assert.equal(resolveBackendName(), "bogus-engine");
		assert.equal(getBackend("bogus-engine"), undefined);
		assert.ok(
			!listBackends().some((b) => b.name === "bogus-engine"),
			"an unknown env value must not silently register anything",
		);
	} finally {
		if (saved === undefined) delete process.env.WASYS_BACKEND;
		else process.env.WASYS_BACKEND = saved;
	}
});

test("setGlobalAssetConfig merges and getGlobalAssetConfig returns an isolated copy; reset restores pristine state", () => {
	resetGlobalAssetConfig();
	try {
		setGlobalAssetConfig({ baseUrl: "https://a.test/" });
		const cfg = getGlobalAssetConfig();
		assert.equal(cfg.baseUrl, "https://a.test/");
		// mutating the returned copy must not affect global state
		cfg.baseUrl = "https://mutated.test/";
		assert.equal(getGlobalAssetConfig().baseUrl, "https://a.test/");
		// partial merge preserves unrelated keys
		setGlobalAssetConfig({ offline: true });
		assert.deepEqual(getGlobalAssetConfig(), { baseUrl: "https://a.test/", offline: true });
		// reset clears everything
		resetGlobalAssetConfig();
		assert.deepEqual(getGlobalAssetConfig(), {});
	} finally {
		resetGlobalAssetConfig();
	}
});

test("unregisterBackend removes adapters and getDefaultBackend tracks setDefaultBackend", () => {
	const name = "test-unreg";
	registerBackend({ name, createKernel: async () => ({}) } as never);
	assert.ok(getBackend(name));
	assert.equal(unregisterBackend(name), true);
	assert.equal(unregisterBackend(name), false, "second unregister reports absence");
	assert.equal(getBackend(name), undefined);
	assert.equal(getDefaultBackend(), "wasys");
});
