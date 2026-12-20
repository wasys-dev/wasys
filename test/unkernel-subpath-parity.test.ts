import assert from "node:assert/strict";
import test from "node:test";

import * as wasysUnkernel from "../src/unkernel-node.ts";

// The `wasys/unkernel` subpath must stay a drop-in superset of `@wasys-dev/unkernel`
// (the four helpers below are unkernel's dual-backend router internals, which wasys
// intentionally does not re-export: wasys IS the backend).
test("wasys/unkernel subpath exports 100% of @wasys-dev/unkernel runtime symbols", async () => {
	const unkernelMod = await import("@wasys-dev/unkernel");
	const intentionalRouterHelpers = new Set([
		"UNKERNEL_BACKEND_CAPABILITIES",
		"applyOnDemandUnkernelAssetOptions",
		"createKernelWithWasysSwitch",
		"registerUnkernelBackend",
	]);
	const wasysKeys = new Set(Object.keys(wasysUnkernel));
	const missing = Object.keys(unkernelMod).filter((k) => !wasysKeys.has(k) && !intentionalRouterHelpers.has(k));
	assert.deepEqual(missing, [], `Unexpected missing @wasys-dev/unkernel exports in wasys/unkernel: ${missing.join(", ")}`);
});
