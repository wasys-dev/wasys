import assert from "node:assert/strict";
import test from "node:test";

import { JIT_CAP, createJitHost, emptyJitStats } from "../src/core/jit-host.ts";

// Minimal valid Wasm module importing env.memory and exporting f(i32) -> i32 returning arg0 + 41.
const ADD41_WASM = new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	0x01, 0x06, 0x01, 0x60, 0x01, 0x7f, 0x01, 0x7f,
	0x02, 0x0f, 0x01, 0x03, 0x65, 0x6e, 0x76, 0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x01,
	0x03, 0x02, 0x01, 0x00,
	0x07, 0x05, 0x01, 0x01, 0x66, 0x00, 0x00,
	0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x41, 0x29, 0x6a, 0x0b,
]);

test("createJitHost reports capability bits and installs/frees Wasm modules in WebAssembly.Table", () => {
	const memory = new WebAssembly.Memory({ initial: 1 });
	const table = new WebAssembly.Table({ initial: 4, element: "anyfunc" });
	const host = createJitHost({ mem32: true, simd: true, tailCall: true });
	const imp = host.imports(memory, table);

	const caps = imp.kw_host_jit_caps();
	assert.ok((caps & JIT_CAP.AVAILABLE) !== 0);
	assert.ok((caps & JIT_CAP.MEM32) !== 0);
	assert.ok((caps & JIT_CAP.TABLE) !== 0);
	assert.ok((caps & JIT_CAP.SIMD) !== 0);
	assert.ok((caps & JIT_CAP.TAIL_CALL) !== 0);
	assert.equal(host.stats().requested, true);

	new Uint8Array(memory.buffer, 64, ADD41_WASM.byteLength).set(ADD41_WASM);
	const rc = imp.kw_host_jit_compile(64, ADD41_WASM.byteLength, 2, 0);
	assert.equal(rc, 0);
	const fn = table.get(2) as (x: number) => number;
	assert.equal(typeof fn, "function");
	assert.equal(fn(1), 42);

	let s = host.stats();
	assert.equal(s.compiled, 1);
	assert.equal(s.live, 1);
	assert.equal(s.maxLive, 1);
	assert.equal(s.failed, 0);

	imp.kw_host_jit_free(2);
	assert.equal(table.get(2), null);
	s = host.stats();
	assert.equal(s.live, 0);
	assert.equal(s.freed, 1);
});

test("createJitHost counts invalid modules as failed and emptyJitStats defaults cleanly", () => {
	const memory = new WebAssembly.Memory({ initial: 1 });
	const table = new WebAssembly.Table({ initial: 2, element: "anyfunc" });
	const host = createJitHost();
	const imp = host.imports(memory, table);

	new Uint8Array(memory.buffer, 0, 4).set([0xde, 0xad, 0xbe, 0xef]);
	assert.equal(imp.kw_host_jit_compile(0, 4, 1, 0), -1);
	assert.equal(host.stats().failed, 1);
	assert.equal(emptyJitStats(false).enabled, false);
});
