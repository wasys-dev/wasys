import test from "node:test";
import assert from "node:assert/strict";
import {
	CameraBridge,
	EVDEV_OP,
	FrameClient,
	RemoteEvdev,
	SoundBridge,
	SoundInBridge,
	sharedNow,
	type ToWorker,
} from "../src/core/index.ts";
import { spawnNodeCpu, spawnNodeWorker } from "../src/node.ts";
import { inlineCpuUrl, inlineWorkerUrl, spawnWebCpu, spawnWebWorker, webCpuBlock, webCpuBlocker } from "../src/web.ts";

test("Unkernel MIT RemoteEvdev and FrameClient handle events and frames", async () => {
	assert.equal(typeof sharedNow(), "number");
	const msgs: ToWorker[] = [];
	const ev = new RemoteEvdev((m) => msgs.push(m));
	ev.setMask(1 << 0); // INPUT_KEYBOARD
	assert.equal(ev.keyboardOpen, true);
	assert.equal(ev.key(30, true), true);
	ev.flush();
	assert.deepEqual(msgs[0], { t: "evdev", ops: [EVDEV_OP.key, 30, 1] });
	ev.close();

	const fcMsgs: ToWorker[] = [];
	const fc = new FrameClient((m) => fcMsgs.push(m));
	fc.setMode({ width: 2, height: 1, stride: 8, format: 0 });
	fc.receive(1, { width: 2, height: 1, stride: 8, format: 0 }, new Uint8Array(8));
	const frame = fc.frame();
	assert.ok(frame);
	assert.equal(frame.width, 2);
	assert.equal(frame.height, 1);
	assert.equal(fc.seq, 1);
	fc.close();
});

test("Unkernel MIT SoundBridge, SoundInBridge, CameraBridge, and spawners export cleanly", () => {
	assert.equal(typeof SoundBridge, "function");
	assert.equal(typeof SoundInBridge, "function");
	assert.equal(typeof CameraBridge, "function");
	assert.equal(typeof spawnNodeWorker, "function");
	assert.equal(typeof spawnNodeCpu, "function");
	assert.equal(typeof spawnWebWorker, "function");
	assert.equal(typeof inlineWorkerUrl, "function");
	assert.equal(typeof spawnWebCpu, "function");
	assert.equal(typeof inlineCpuUrl, "function");
	const block = webCpuBlock();
	assert.ok(block && block.reason === "unsupported");
	assert.equal(typeof webCpuBlocker(), "string");
});
