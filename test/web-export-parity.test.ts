import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Intentional internal @wasys-dev/unkernel dual-backend switch helpers
// (excluded from both Node and Web public re-exports).
const INTERNAL_SWITCH_HELPERS = new Set([
	"UNKERNEL_BACKEND_CAPABILITIES",
	"applyOnDemandUnkernelAssetOptions",
	"createKernelWithWasysSwitch",
	"registerUnkernelBackend",
]);

test("web export parity: dist/unkernel-web.js and dist/web.js export 100% of @wasys-dev/unkernel/web public symbols", async () => {
	const [unk, uweb, wweb] = await Promise.all([
		import("@wasys-dev/unkernel/web"),
		import("../dist/unkernel-web.js"),
		import("../dist/web.js"),
	]);
	const publicKeys = Object.keys(unk).filter((k) => !INTERNAL_SWITCH_HELPERS.has(k)).sort();
	assert.ok(publicKeys.length >= 300, `expected >= 300 @wasys-dev/unkernel/web exports, got ${publicKeys.length}`);

	const uwebKeys = new Set(Object.keys(uweb));
	const wwebKeys = new Set(Object.keys(wweb));
	const missingUweb = publicKeys.filter((k) => !uwebKeys.has(k));
	const missingWweb = publicKeys.filter((k) => !wwebKeys.has(k));

	assert.deepEqual(missingUweb, [], `dist/unkernel-web.js missing exports: ${missingUweb.join(", ")}`);
	assert.deepEqual(missingWweb, [], `dist/web.js missing exports: ${missingWweb.join(", ")}`);
});

test("web export parity: dist/unkernel-web.js and dist/web.js have zero static node:* imports", () => {
	for (const rel of ["dist/unkernel-web.js", "dist/web.js"]) {
		const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
		assert.doesNotMatch(src, /(?:from|import)\s*["']node:/, `${rel} must not statically import node:*`);
	}
});
