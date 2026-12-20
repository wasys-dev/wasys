import assert from "node:assert/strict";
import test from "node:test";

import { DisplayHost, GpuHost, SoundHost, VkHost } from "../src/core/devices.ts";
import { createGuiEventBridge } from "../src/node/gui-worker-provider.ts";

// ---- DisplayHost: resolution switches (War3 in-game menu -> game) ----

test("pushFrame survives rapid resolution switches and out buffers of the wrong size", () => {
	const display = new DisplayHost(true);
	const modes: Array<[number, number]> = [];
	display.onFrame?.(() => {});
	const off = display.onFrame!((f) => modes.push([f.width, f.height]));
	for (const [w, h] of [[800, 600], [1024, 768], [640, 480], [800, 600]] as const) {
		display.pushFrame({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) });
	}
	assert.deepEqual(modes, [[800, 600], [1024, 768], [640, 480], [800, 600]]);
	// A stale (pre-resize, wrong-size) out buffer must not throw or overflow.
	const stale = new Uint8ClampedArray(640 * 480 * 4);
	const frame = display.frame(stale)!;
	assert.equal(frame.width, 800);
	assert.equal(frame.height, 600);
	assert.equal(frame.data.length, 800 * 600 * 4);
	assert.notEqual(frame.data, stale, "a mismatched out buffer is replaced, not overflowed");
	// A correctly sized out buffer is reused in place.
	const reused = display.frame(frame.data)!;
	assert.equal(reused.data, frame.data);
	off();
});

// ---- GUI bridge: present backpressure / dropped-frame accounting ----

test("superseded buffered presents count as dropped; one frame flushes on attach", () => {
	const frames: number[] = [];
	let detached = 0;
	const bridge = createGuiEventBridge({});
	const present = (count: number) =>
		bridge.handleMessage({
			type: "gui_present", handle: 1, x: 0, y: 0, width: 4, height: 4,
			surfaceWidth: 4, surfaceHeight: 4, format: 0x34325258, strideBytes: 16, count,
			pixels: new Uint8Array(4 * 4 * 4),
		});
	bridge.handleMessage({ type: "gui_surface_create", handle: 1, width: 4, height: 4, format: 0, strideBytes: 16 });
	present(1);
	present(2);
	present(3);
	assert.equal(bridge.stats().framesDropped, 2, "presents 1 and 2 were superseded before any flush");
	assert.equal(bridge.stats().framesDelivered, 0);
	bridge.attach({ display: { pushFrame: (f) => frames.push(f.width), detach: () => detached++ } });
	assert.equal(frames.length, 1);
	assert.equal(bridge.stats().framesDelivered, 1);
	// With a display attached, presents deliver straight through: no further drops.
	present(4);
	present(5);
	assert.equal(bridge.stats().framesDropped, 2);
	assert.equal(bridge.stats().framesDelivered, 3);
	assert.equal(detached, 0);
});

// ---- Chrome 153 consumption contract: gui_present pixels are ImageData-ready ----

test("attached presents carry exactly width*height*4 pixels (ImageData-safe) across resizes", () => {
	const frames: Array<{ width: number; height: number; data: Uint8ClampedArray }> = [];
	const bridge = createGuiEventBridge({
		display: { pushFrame: (f) => frames.push({ width: f.width, height: f.height, data: f.data }), detach: () => {} },
	});
	// Chrome does: new ImageData(new Uint8ClampedArray(msg.pixels), msg.width, msg.height)
	const asImageData = (f: { width: number; height: number; data: Uint8ClampedArray }) => {
		assert.equal(f.data.length, f.width * f.height * 4, "ImageData requires an exact pixel count");
		return { w: f.width, h: f.height };
	};
	bridge.handleMessage({ type: "gui_surface_create", handle: 1, width: 640, height: 480, format: 0x34325258, strideBytes: 2560 });
	const present = (count: number) =>
		bridge.handleMessage({
			type: "gui_present", handle: 1, x: 0, y: 0, width: 640, height: 480,
			surfaceWidth: 640, surfaceHeight: 480, format: 0x34325258, strideBytes: 2560, count,
			pixels: new Uint8Array(640 * 480 * 4),
		});
	present(1);
	assert.deepEqual(asImageData(frames[frames.length - 1]!), { w: 640, h: 480 });
	// War3 switches in-game resolution: the composed frame follows the new size.
	bridge.handleMessage({ type: "gui_surface_create", handle: 1, width: 1024, height: 768, format: 0x34325258, strideBytes: 4096 });
	present(2);
	assert.deepEqual(asImageData(frames[frames.length - 1]!), { w: 1024, h: 768 });
});

// ---- SoundHost: continuous PCM streaming ----

test("SoundHost.push accumulates frames, tracks lag, and auto-restarts after close", () => {
	const chunks: number[] = [];
	const sound = new SoundHost({ onChunk: (pcm) => chunks.push(pcm.byteLength) });
	sound.markOpen();
	const pcm = new Uint8Array(48000 * 2 * 2); // 1 s stereo s16le
	for (let i = 0; i < 60; i++) sound.push(pcm); // ~60 fps push cadence
	assert.equal(sound.playing, true);
	assert.equal(sound.stats.chunks, 60);
	assert.equal(sound.stats.frames, 60 * 48000);
	assert.equal(chunks.length, 60);
	assert.ok(sound.stats.maxLagMs >= 0);
	sound.close();
	assert.equal(sound.playing, false);
	// A push after close restarts the stream (guest keeps writing).
	sound.push(new Uint8Array(64));
	assert.equal(sound.playing, true);
	assert.equal(sound.stats.starts, 2);
	// Odd-length chunks floor to whole frames.
	const before = sound.stats.frames;
	sound.push(new Uint8Array(7));
	assert.equal(sound.stats.frames, before + 1);
});

// ---- GpuHost / VkHost: device loss and stream reuse ----

test("GpuHost context loss/renewal is idempotent; VkHost stream counts stay balanced", () => {
	const gpu = new GpuHost({ backend: "webgl2" });
	gpu.submitFrame();
	gpu.submitFrame();
	gpu.contextLost("device removed");
	gpu.contextLost("again"); // idempotent: one loss
	gpu.contextRenewed();
	gpu.contextRenewed(); // idempotent: one renewal
	gpu.contextLost();
	gpu.contextRenewed();
	// The most recent loss message wins, even across an idempotent repeat.
	assert.deepEqual(gpu.rendererStats(), { contextLost: false, losses: 2, renewals: 2, lastError: "again" });
	assert.equal(gpu.stats().framesRendered, 2);

	const vk = new VkHost({ naga: true });
	vk.openStream();
	vk.openStream();
	vk.closeStream();
	assert.equal(vk.rendererStats().connections, 1);
	assert.equal(vk.rendererStats().opened, 2);
	vk.deviceLost();
	assert.equal(vk.rendererStats().connections, 0);
	assert.equal(vk.rendererStats().losses, 1);
	vk.closeStream(); // underflow-clamped, not negative
	assert.equal(vk.rendererStats().connections, 0);
});
