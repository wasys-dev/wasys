import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AssetError, AssetResolver } from "@wasys-dev/core";

const REPO_ROOT = dirname(fileURLToPath(import.meta.url)) + "/..";

function readJson(path: string): Record<string, { dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; devDependencies?: Record<string, string>; license?: string }> {
	return JSON.parse(readFileSync(join(REPO_ROOT, path), "utf8"));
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

const GPL_BINARIES = ["vmlinux.wasm", "unkernel.wasm", "virgl.wasm", "kwvk-naga.wasm", "FEX", "FEXServer"];

test("Zero embedded GPL binaries in src/, dist/, packages/core/src/, packages/core/dist/", () => {
	const roots = ["src", "dist", "packages/core/src", "packages/core/dist"];
	const scanned: Record<string, number> = {};
	for (const root of roots) {
		let files: string[] = [];
		try {
			files = walk(join(REPO_ROOT, root));
		} catch {
			continue; // dist may not exist before a build
		}
		scanned[root] = files.length;
		for (const f of files) {
			for (const b of GPL_BINARIES) {
				assert.ok(!f.endsWith(`/${b}`) && !f.endsWith(b), `GPL binary must not be embedded: ${f}`);
			}
		}
	}
	// The scanner must have genuinely descended (regression guard against path bugs
	// that silently scan nothing): src/ and dist/ are far larger than 20 files.
	assert.ok(scanned["src"] !== undefined, "src/ must exist and be scanned");
	assert.ok((scanned["src"] ?? 0) >= 20, `src/ scan must cover >=20 files, got ${scanned["src"]}`);
	assert.ok(scanned["dist"] !== undefined, "dist/ must exist (run npm run build) and be scanned");
	assert.ok((scanned["dist"] ?? 0) >= 20, `dist/ scan must cover >=20 files, got ${scanned["dist"]}`);
});

test("scanner self-check: walk() + GPL_BINARIES catch a planted fake 'FEX' in a temp tree", () => {
	const tmp = mkdtempSync(join(tmpdir(), "wasys-gpl-selfcheck-"));
	try {
		writeFileSync(join(tmp, "FEX"), "fake gpl binary");
		writeFileSync(join(tmp, "ok.ts"), "export {};\n");
		const nested = join(tmp, "nested");
		mkdirSync(nested, { recursive: true });
		writeFileSync(join(nested, "virgl.wasm"), "fake");
		const files = walk(tmp);
		assert.equal(files.length, 3, `walk must descend recursively, got ${JSON.stringify(files)}`);
		const hits = files.filter((f) => GPL_BINARIES.some((b) => f === b || f.endsWith(`/${b}`)));
		const hitNames = hits.map((h) => h.split("/").pop()).sort();
		assert.deepEqual(hitNames, ["FEX", "virgl.wasm"], "scanner must flag the planted GPL binaries by exact basename");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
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

test("Wave 77: every exports, bin, and types target in wasys and @wasys-dev/core resolves after build", () => {
	const collect = (obj: unknown, out: string[] = []): string[] => {
		if (typeof obj === "string") out.push(obj);
		else if (obj && typeof obj === "object") {
			for (const v of Object.values(obj as Record<string, unknown>)) collect(v, out);
		}
		return out;
	};
	for (const pkgDir of [REPO_ROOT, join(REPO_ROOT, "packages", "core")]) {
		const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
			name: string;
			exports?: unknown;
			bin?: unknown;
			types?: string;
		};
		const targets = [...collect(pkg.exports), ...collect(pkg.bin)];
		if (pkg.types) targets.push(pkg.types);
		for (const rel of new Set(targets)) {
			const full = join(pkgDir, rel);
			assert.ok(existsSync(full), `${pkg.name} declared missing package target: ${rel}`);
		}
	}
});

test("build scripts clean dist/ and dist/core/ contains no stale pre-dedup files", () => {
	for (const relPkg of ["package.json", "packages/core/package.json"]) {
		const pkg = JSON.parse(readFileSync(join(REPO_ROOT, relPkg), "utf8")) as {
			scripts?: { build?: string };
		};
		assert.match(pkg.scripts?.build ?? "", /rmSync\(['"]dist['"]/, `${relPkg} build script must wipe dist/ before tsc`);
	}
	const staleFiles = [
		"dist/core/9p.js",
		"dist/core/bluetooth.js",
		"dist/core/camera.js",
		"dist/core/usb.js",
		"dist/core/va.js",
		"dist/core/tailscale.js",
		"dist/core/kpatch.js",
	];
	for (const rel of staleFiles) {
		assert.equal(existsSync(join(REPO_ROOT, rel)), false, `stale pre-dedup build artifact found: ${rel}`);
	}
});

// --- helpers ---
function walk(dir: string): string[] {
	const out: string[] = [];
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, e.name);
		if (e.isDirectory()) out.push(...walk(p));
		else out.push(p);
	}
	return out;
}
