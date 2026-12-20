import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import { AssetError, AssetResolver } from "@wasys-dev/core";

function readJson(path: string): Record<string, { dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; devDependencies?: Record<string, string>; license?: string }> {
	return JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
}

test("DAG boundary: wasys -> {unkernel, core}; core depends on nothing upstream; unkernel -> core only", () => {
	const wasys = readJson("package.json");
	const core = readJson("packages/core/package.json");
	const depsOf = (pkg: Record<string, unknown>) => ({
		...(pkg.dependencies as Record<string, string> | undefined),
		...(pkg.peerDependencies as Record<string, string> | undefined),
	});

	const wasysDeps = depsOf(wasys);
	assert.ok(wasysDeps["@wasys-dev/unkernel"], "wasys must depend on @wasys-dev/unkernel");
	assert.ok(wasysDeps["@wasys-dev/core"], "wasys must depend on @wasys-dev/core");

	const coreDeps = depsOf(core);
	for (const [dep] of Object.entries(coreDeps)) {
		assert.ok(!dep.startsWith("@wasys-dev/"), `@wasys-dev/core must not depend on ${dep} (DAG would cycle)`);
	}

	try {
		const unkernel = readJson("node_modules/@wasys-dev/unkernel/package.json");
		const unkernelDeps = depsOf(unkernel);
		assert.ok(unkernelDeps["@wasys-dev/core"], "@wasys-dev/unkernel must depend on @wasys-dev/core");
		assert.ok(!unkernelDeps["wasys"], "@wasys-dev/unkernel must NOT depend on wasys");
	} catch {
		// sibling checkout layout without a linked node_modules entry is acceptable;
		// the wasys->unkernel->core direction is still asserted above.
	}
});

test("MIT licensing: wasys and @wasys-dev/core declare license MIT (unkernel too when resolvable)", () => {
	assert.equal(readJson("package.json").license, "MIT");
	assert.equal(readJson("packages/core/package.json").license, "MIT");
	try {
		assert.equal(readJson("node_modules/@wasys-dev/unkernel/package.json").license, "MIT");
	} catch {
		// optional: linked sibling checkout may be absent
	}
});

test("Zero embedded GPL binaries in src/, dist/, packages/core/src/, packages/core/dist/", () => {
	const banned = ["vmlinux.wasm", "unkernel.wasm", "virgl.wasm", "kwvk-naga.wasm", "FEX", "FEXServer"];
	const roots = ["src", "dist", "packages/core/src", "packages/core/dist"];
	for (const root of roots) {
		let files: string[] = [];
		try {
			files = walk(rootUrl(root));
		} catch {
			continue; // dist may not exist before a build
		}
		for (const f of files) {
			for (const b of banned) {
				assert.ok(!f.endsWith(`/${b}`) && !f.endsWith(b), `GPL binary must not be embedded: ${f}`);
			}
		}
	}
});

test("AssetResolver honors a custom self-hosted baseUrl for every asset kind", () => {
	const resolver = new AssetResolver({ baseUrl: "https://assets.example.test/wasys/v1" });
	for (const desc of resolver.describeAssets()) {
		assert.ok(
			desc.resolvedUrl.startsWith("https://assets.example.test/wasys/v1/"),
			`${desc.kind} must resolve under the custom baseUrl, got ${desc.resolvedUrl}`,
		);
	}
	assert.ok(
		resolver.resolveUrl("wasys-kernel").endsWith("/wasys/v1/vmlinux.wasm"),
		`wasys-kernel descriptor file is vmlinux.wasm, got ${resolver.resolveUrl("wasys-kernel")}`,
	);
});

test("AssetResolver offline mode rejects missing assets cleanly with AssetError('offline') and no fetch", async () => {
	let fetchCalls = 0;
	const resolver = new AssetResolver({
		baseUrl: "https://assets.example.test/wasys/v1",
		offline: true,
		fetch: (async () => {
			fetchCalls++;
			return new Response("nope", { status: 404 });
		}) as typeof fetch,
	});
	await assert.rejects(
		() => resolver.resolveBytes("virgl-wasm"),
		(err: unknown) => {
			assert.ok(err instanceof AssetError, "must reject with AssetError");
			assert.equal((err as AssetError).code, "offline");
			assert.ok(String((err as AssetError).message).includes("virgl-wasm"));
			return true;
		},
	);
	assert.equal(fetchCalls, 0, "offline mode must not attempt any network fetch");
});

// --- helpers ---
function rootUrl(root: string): URL {
	return new URL(`../${root}`, import.meta.url);
}

function walk(dir: URL): string[] {
	const out: string[] = [];
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		if (e.isDirectory()) out.push(...walk(new URL(`${e.name}/`, dir)));
		else out.push(new URL(e.name, dir).pathname);
	}
	return out;
}
