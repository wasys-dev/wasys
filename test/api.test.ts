import test from "node:test";
import assert from "node:assert/strict";
import { BootError, DisplayHost, InputHost, checkSupport, createCodeArenaBridge, createKernel, directBackend, wispBackend } from "../dist/node.js";

test("checkSupport reports Wasm capabilities on Node", () => {
	const report = checkSupport();
	assert.equal(report.wasm, true);
	assert.equal(report.sharedArrayBuffer, true);
	assert.equal(report.simd, true);
	assert.equal(report.tailCall, true);
	assert.equal(report.memory64, true);
});

test("createKernel configures display, evdev, sound, net, and codeArena", async () => {
	let receivedBytes = 0;
	const vm = await createKernel({
		memoryMiB: 128,
		display: { width: 800, height: 600 },
		sound: true,
		net: directBackend(),
		codeArena: { enabled: true, cacheKey: "test-arena" },
		onOutput: (b) => {
			receivedBytes += b.byteLength;
		},
	});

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

test("DisplayHost and InputHost support frame streaming and event draining", () => {
	const display = new DisplayHost({ width: 2, height: 2 });
	const frames: number[] = [];
	const unsubFrame = display.onFrame((f) => frames.push(f.data[0]));
	display.pushFrame({ width: 2, height: 2, data: new Uint8ClampedArray(16).fill(42) });
	assert.deepEqual(frames, [42]);
	assert.equal(display.frame()?.data[0], 42);
	unsubFrame();

	const input = new InputHost();
	const seen: string[] = [];
	const unsubEv = input.onEvent((ev) => seen.push(ev.kind));
	input.key(30, true);
	input.mouseMove(5, -3);
	unsubEv();
	assert.deepEqual(seen, ["key", "mouseMove"]);
	assert.equal(input.state.keyboardOpen, true);
	assert.equal(input.state.mouseOpen, true);
	const drained = input.drainEvents();
	assert.equal(drained.length, 2);
	assert.equal(input.drainEvents().length, 0);
});
