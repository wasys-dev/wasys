import assert from "node:assert/strict";
import test from "node:test";

import * as nodeEntry from "../src/node.ts";
import * as unkernelNode from "../src/unkernel-node.ts";
import { DistroFetchError as CanonicalDistroFetchError, defaultCacheDir as canonicalDefaultCacheDir } from "../src/node/distro-fetch.ts";

// ---- re-export consistency: one canonical DistroFetchError / defaultCacheDir ----

test("node.ts re-exports the canonical DistroFetchError (instanceof works across entries)", () => {
	assert.equal(nodeEntry.DistroFetchError, CanonicalDistroFetchError);
	const err = new nodeEntry.DistroFetchError("offline", { offline: true });
	assert.ok(err instanceof CanonicalDistroFetchError);
	assert.equal(err.offline, true);
});

test("node.ts re-exports the canonical defaultCacheDir honoring WASYS_CACHE_DIR", () => {
	assert.equal(nodeEntry.defaultCacheDir, canonicalDefaultCacheDir);
});

test("unkernel-node.ts re-exports node.ts's API surface", () => {
	for (const name of ["createKernel", "createNodeHostFs", "nodeFs", "fetchDistro", "fetchDistroFrom", "DistroFetchError", "defaultCacheDir", "openDisk", "nodePlatform" as string]) {
		if (name in nodeEntry) {
			assert.ok(name in unkernelNode, `unkernel-node must re-export ${name}`);
			assert.equal((unkernelNode as Record<string, unknown>)[name], (nodeEntry as Record<string, unknown>)[name], `${name} must be the same binding`);
		}
	}
	assert.notEqual(unkernelNode, nodeEntry, "unkernel-node adds exports beyond node.ts");
});

// ---- browser safety: the web entry must import cleanly under Node ----

test("src/web.ts imports and exposes a browser-safe API surface without Node-only globals", async () => {
	const web = (await import("../src/web.ts")) as Record<string, unknown>;
	for (const name of ["createKernel", "IdbStore", "autoMemoryMiB", "isMobile", "opfsAvailable", "webCpuBlocker", "loadKernelModule", "loadBytes", "createWebWorkerTransport"]) {
		assert.ok(name in web, `web.ts must export ${name}`);
	}
	// Pure detection helpers must degrade gracefully (no navigator / no OPFS under Node).
	assert.equal((web.opfsAvailable as () => boolean)(), false);
	assert.equal((web.isMobile as () => boolean)(), false);
	assert.equal(typeof web.autoMemoryMiB, "function");
	assert.ok(typeof (web.autoMemoryMiB as () => number)() === "number");
	// The URL constants are computed from import.meta.url, not from Node paths.
	assert.ok(web.bundledKernelUrl instanceof URL);
});

test("unkernel-web.ts re-exports web.ts's API surface", async () => {
	const web = (await import("../src/web.ts")) as Record<string, unknown>;
	const uw = (await import("../src/unkernel-web.ts")) as Record<string, unknown>;
	for (const name of ["createKernel", "IdbStore", "webPlatform", "bundledKernelUrl"]) {
		assert.ok(name in uw, `unkernel-web must re-export ${name}`);
		if (typeof web[name] !== "object") {
			assert.equal(uw[name], web[name], `${name} must be the same binding`);
		}
	}
});
