import assert from "node:assert/strict";
import test from "node:test";

import {
	GUI_PROVIDER_ID,
	createGuiEventBridge,
	createGuiWorkerImportProvider,
	type GuiBridgeMessage,
	type GuiProviderInstance,
} from "../src/node/gui-worker-provider.ts";

// ---- worker-side provider: oversized surface dimensions rejected ----

function fakeModule(importNames: string[]): WebAssembly.Module {
	// A minimal wasm module with the requested imports is overkill; the provider
	// only inspects WebAssembly.Module.imports(module). Build one via a tiny binary.
	// Simplest: compile a module importing a no-op from wasm_display.
	const parts: number[] = [
		0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	];
	// import section: (import "wasm_display" "surface_create" (func))
	const name = (s: string) => { const b = new TextEncoder().encode(s); return [b.length, ...b]; };
	const importBytes = [
		0x01, // one import
		...name("wasm_display"),
		...name(importNames[0] ?? "surface_create"),
		0x00, 0x00, // func, type index 0
	];
	// type section: () -> i32
	const typeBytes = [0x01, 0x60, 0x00, 0x01, 0x7f];
	const section = (id: number, body: number[]) => [id, body.length, ...body];
	const bytes = new Uint8Array([...parts, ...section(1, typeBytes), ...section(2, importBytes)]);
	return new WebAssembly.Module(bytes);
}

function fakeMemory(byteLength = 1 << 20): WebAssembly.Memory {
	return { buffer: new ArrayBuffer(byteLength) } as unknown as WebAssembly.Memory;
}

test("surface_create rejects zero/negative and oversized dimensions with EINVAL", () => {
	const provider = createGuiWorkerImportProvider();
	const inst = provider.createInstance({ module: fakeModule(["surface_create"]), memory: fakeMemory(), address: "i64" });
	const sc = inst.imports.wasm_display!.surface_create;
	assert.ok(sc(-4, 10, 0, 0n, 0) === -22, "negative width rejected");
	assert.ok(sc(10, 0, 0, 0n, 0) === -22, "zero height rejected");
	assert.ok(sc(16385, 1, 0, 0n, 0) === -22, "over-cap width rejected");
	assert.ok(sc(1, 16385, 0, 0n, 0) === -22, "over-cap height rejected");
	assert.ok(sc(64, 32, 0x34325258, 0n, 0) > 0, "normal surface accepted");
	assert.equal(inst.stats().surfaces, 1);
});

test("surface_present clamps the rect and bounds-checks against guest memory", () => {
	const emitted: GuiBridgeMessage[] = [];
	const provider = createGuiWorkerImportProvider({ emit: (m) => emitted.push(m) });
	const mem = fakeMemory(1 << 20);
	const inst = provider.createInstance({ module: fakeModule(["surface_create"]), memory: mem, address: "i64" });
	const sc = inst.imports.wasm_display!.surface_create;
	const sp = inst.imports.wasm_display!.surface_present;
	const h = sc(64, 32, 0x34325258, 0n, 0) as number;
	// In-bounds present succeeds and emits pixels sized for the rect.
	assert.equal(sp(h, 0, 0, 64, 32, 0), 0);
	const present = emitted.find((m) => m.type === "gui_present") as Extract<GuiBridgeMessage, { type: "gui_present" }>;
	assert.equal(present.width, 64);
	assert.equal(present.height, 32);
	assert.equal(present.pixels!.byteLength, 64 * 32 * 4);
	// Present with no surface handle: EBADF, not a crash.
	assert.equal(sp(999, 0, 0, 8, 8, 0), -9);
});

// ---- host-side bridge: malformed messages and double-detach idempotency ----

test("the bridge ignores malformed present/create messages instead of throwing", () => {
	const bridge = createGuiEventBridge();
	assert.doesNotThrow(() => bridge.handleMessage(null));
	assert.doesNotThrow(() => bridge.handleMessage(42));
	assert.doesNotThrow(() => bridge.handleMessage({ type: "gui_present", handle: 1, y: 0, x: 0, width: 4, height: 4 }));
	// present for an unknown surface, and a create with garbage dimensions.
	assert.equal(bridge.handleMessage({ type: "gui_present", handle: 1, x: 0, y: 0, width: 4, height: 4, surfaceWidth: 4, surfaceHeight: 4, format: 0, strideBytes: 16, count: 1 }), true);
	assert.equal(bridge.handleMessage({ type: "gui_surface_create", handle: 2, width: -5, height: 0, format: 0, strideBytes: 0 }), true);
	assert.equal(bridge.stats().surfaces, 0, "garbage create must not register a surface");
});

test("repeated destroy of the last surface detaches the display only once", () => {
	let detachCount = 0;
	const bridge = createGuiEventBridge({ display: { pushFrame() {}, detach() { detachCount++; } } });
	bridge.handleMessage({ type: "gui_surface_create", handle: 1, width: 4, height: 4, format: 0, strideBytes: 16 });
	bridge.handleMessage({ type: "gui_surface_destroy", handle: 1 });
	bridge.handleMessage({ type: "gui_surface_destroy", handle: 1 });
	bridge.handleMessage({ type: "gui_surface_destroy", handle: 1 });
	assert.equal(detachCount, 1, "detach must be idempotent across duplicate destroys");
	assert.equal(bridge.stats().destroyed, 1);
});

test("attach flushes buffered presents and double-attach is harmless", () => {
	const frames: number[] = [];
	let detached = 0;
	const push = (f: { width: number }) => frames.push(f.width);
	const bridge = createGuiEventBridge({}); // no display yet: presents buffer
	// Present before the display is attached: buffered, not delivered.
	bridge.handleMessage({ type: "gui_surface_create", handle: 1, width: 4, height: 4, format: 0, strideBytes: 16 });
	bridge.handleMessage({
		type: "gui_present", handle: 1, x: 0, y: 0, width: 4, height: 4,
		surfaceWidth: 4, surfaceHeight: 4, format: 0x34325258, strideBytes: 16, count: 1,
		pixels: new Uint8Array(4 * 4 * 4),
	});
	assert.equal(frames.length, 0);
	bridge.attach({ display: { pushFrame: push, detach: () => detached++ } });
	assert.equal(frames.length, 1, "the buffered present flushes on attach");
	bridge.attach({ display: { pushFrame: push, detach: () => detached++ } }); // double attach: no duplicate flush
	assert.equal(frames.length, 1);
	assert.equal(detached, 0);
});

// ---- retire/close lifecycle ----

test("retire() and provider.close() release instances; ops on retired instance return EBADF", () => {
	const provider = createGuiWorkerImportProvider();
	const inst: GuiProviderInstance = provider.createInstance({ module: fakeModule(["surface_create"]), memory: fakeMemory(), address: "i64" });
	assert.equal(inst.imports.wasm_display!.surface_create(8, 8, 0, 0n, 0) > 0, true);
	inst.retire();
	assert.equal(inst.imports.wasm_display!.surface_create(8, 8, 0, 0n, 0), -9);
	// Lifetime counters survive retire; the queue does not.
	assert.equal(inst.stats().surfaces, 1);
	assert.equal(inst.stats().queuedEvents, 0);
	// idempotent retire and provider close
	inst.retire();
	assert.doesNotThrow(() => provider.close());
	assert.equal(GUI_PROVIDER_ID, "wasys-gui");
});
