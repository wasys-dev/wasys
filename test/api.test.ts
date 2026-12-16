import test from "node:test";
import assert from "node:assert/strict";
import { BootError, checkSupport, createCodeArenaBridge, createKernel, directBackend, wispBackend } from "../dist/node.js";

test("checkSupport reports Wasm capabilities on Node", () => {
	const report = checkSupport();
	assert.equal(report.wasm, true);
	assert.equal(report.sharedArrayBuffer, true);
	assert.equal(report.simd, true);
	assert.equal(report.tailCall, true);
	assert.equal(report.memory64, true);
});

test("createKernel boots in multiarch mode with display, evdev, sound, and net", async () => {
	let receivedBytes = 0;
	const vm = await createKernel({
		arch: "arm64",
		memoryMiB: 128,
		display: { width: 800, height: 600 },
		sound: true,
		net: directBackend(),
		codeArena: { enabled: true, cacheKey: "test-arena" },
		onOutput: (b) => {
			receivedBytes += b.byteLength;
		},
	});

	assert.equal(vm.arch, "arm64");
	assert.equal(vm.memoryMiB, 128);
	assert.equal(vm.memory64, true);
	assert.deepEqual(vm.display?.mode, { width: 800, height: 600, format: "xrgb8888" });

	vm.evdev?.key(30, true);
	vm.write("hello wasys\n");
	assert.ok(receivedBytes >= 12);

	const frame = vm.frame();
	assert.ok(frame);
	assert.equal(frame.width, 800);
	assert.equal(frame.height, 600);

	vm.updateDisplaySize({ width: 1024, height: 768 });
	assert.equal(vm.display?.mode?.width, 1024);

	const stats = vm.stats();
	assert.equal(stats.cpus, 1);
	assert.ok(stats.uptimeMs >= 0);

	const exitRes = await vm.stop();
	assert.equal(exitRes.kind, "stopped");
	assert.equal(exitRes.code, 0);

	const wisp = wispBackend({ servers: ["wss://wisp.example"] });
	assert.equal(wisp.kind, "wisp");
	const arena = createCodeArenaBridge(true);
	assert.equal(arena.enabled, true);
});

test("BootError captures stage and message", () => {
	const err = new BootError("compile", "invalid module");
	assert.equal(err.stage, "compile");
	assert.equal(err.name, "BootError");
});
