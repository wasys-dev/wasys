import assert from "node:assert/strict";
import test from "node:test";

import {
	BluetoothHost,
	CameraHost,
	SerialHost,
	UsbHost,
	patternSource,
} from "../src/node.ts";
import { DisplayHost, GpuHost, InputHost, SoundHost, SoundInHost, VkHost, xrgbToRgba } from "../src/core/devices.ts";

test("xrgbToRgba ignores non-positive and NaN dimensions and DisplayHost detach/setScanout are idempotent", () => {
	const disp = new DisplayHost({ width: 4, height: 2 });
	assert.deepEqual(disp.mode, { width: 4, height: 2, format: "xrgb8888" });

	const emptyOut = new Uint8ClampedArray(0);
	assert.equal(xrgbToRgba(new Uint8Array(16), 0, 2, emptyOut), emptyOut);
	assert.equal(xrgbToRgba(new Uint8Array(16), 4, 0).length, 0);
	assert.equal(xrgbToRgba(new Uint8Array(16), -2, 2).length, 0);
	assert.equal(xrgbToRgba(new Uint8Array(16), Number.NaN, 2).length, 0);

	// Double detach and double setScanout(null) stay idempotent
	disp.detach();
	assert.equal(disp.stats.detaches, 1);
	disp.detach();
	assert.equal(disp.stats.detaches, 1);
	disp.setScanout(null);
	assert.equal(disp.stats.detaches, 1);
});

test("SoundInHost ignores empty PCM, counts silent frames, and closes idempotently", () => {
	const got: number[] = [];
	const sin = new SoundInHost((pcm) => got.push(pcm.length));

	sin.capture(new Uint8Array(0));
	assert.equal(sin.capturing, false);
	assert.equal(sin.captureStats.starts, 0);
	assert.equal(sin.captureStats.frames, 0);
	assert.equal(got.length, 0);

	// 8 bytes = 2 stereo s16le frames of silence
	sin.capture(new Uint8Array(8));
	assert.equal(sin.capturing, true);
	assert.equal(sin.captureStats.starts, 1);
	assert.equal(sin.captureStats.frames, 2);
	assert.equal(sin.captureStats.silentFrames, 2);
	assert.deepEqual(got, [8]);

	// Non-silent 4 bytes = 1 stereo s16le frame
	sin.capture(new Uint8Array([1, 0, 0, 0]));
	assert.equal(sin.captureStats.frames, 3);
	assert.equal(sin.captureStats.silentFrames, 2);
	assert.deepEqual(got, [8, 4]);

	sin.close();
	sin.close();
	assert.equal(sin.capturing, false);
});

test("SoundHost, GpuHost, VkHost, and InputHost bounds & idempotent lifecycle", () => {
	const states: boolean[] = [];
	const snd = new SoundHost({ onState: (p) => states.push(p) });
	snd.close(); // not playing -> no state callback
	assert.deepEqual(states, []);
	snd.markOpen();
	snd.push(new Uint8Array(8)); // 2 frames
	assert.equal(snd.stats.frames, 2);
	assert.equal(snd.stats.chunks, 1);
	snd.close();
	snd.close();
	assert.deepEqual(states, [true, false]);

	const gpu = new GpuHost({ backend: "webgpu" });
	gpu.contextLost("oom");
	gpu.contextLost("oom-again");
	assert.equal(gpu.rendererStats().losses, 1);
	assert.equal(gpu.rendererStats().lastError, "oom-again");
	gpu.contextRenewed();
	gpu.contextRenewed();
	assert.equal(gpu.rendererStats().renewals, 1);
	assert.equal(gpu.rendererStats().contextLost, false);

	const vk = new VkHost({ naga: false });
	vk.closeStream();
	assert.equal(vk.connections, 0);
	vk.openStream();
	vk.openStream();
	assert.equal(vk.connections, 2);
	vk.deviceLost();
	assert.equal(vk.connections, 0);
	assert.equal(vk.rendererStats().losses, 1);
	assert.equal(vk.rendererStats().opened, 2);

	const input = new InputHost();
	const off = input.onEvent(() => {});
	off();
	off();
	for (let i = 0; i < 8200; i++) input.key(30, true);
	assert.equal(input.stats.delivered, 8192);
	assert.equal(input.stats.dropped, 8);
	assert.equal(input.drainEvents().length, 8192);
	assert.equal(input.drainEvents().length, 0);
});

test("re-exported CameraHost, SerialHost, UsbHost, BluetoothHost handle close/detach idempotently", async () => {
	const mem = () => new WebAssembly.Memory({ initial: 1 });
	const cam = new CameraHost({ enabled: patternSource(undefined, { width: 160, height: 120, fps: 15 }), memory: mem });
	cam.close();
	cam.close();
	assert.equal(cam.stats.frames, 0);

	const ser = new SerialHost({ enabled: true, memory: mem });
	await ser.detach(0);
	await ser.detach(0);

	const usb = new UsbHost({ enabled: true, memory: mem });
	await usb.detach(0);
	await usb.detach(0);

	const bt = new BluetoothHost({ enabled: true, memory: mem });
	await bt.detach();
	await bt.detach();
});
