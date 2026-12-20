import test from "node:test";
import assert from "node:assert/strict";
import { SoundInHost } from "../src/core/devices.ts";
import { createCodeArenaBridge } from "../src/core/devices.ts";
import { MountManager } from "../src/core/fs.ts";
import { KernelInstance } from "../src/core/kernel.ts";
import { bootWithRuntime, type KernelRuntimeModule } from "../src/core/runtime-adapter.ts";

test("SoundInHost tracks open/start/capture/silence/stop/close and emits onState", () => {
	const events: Array<{ event: string; open: boolean; playing: boolean; rate: number | undefined; channels: number | undefined }> = [];
	const host = new SoundInHost({
		onState: (state, event) => {
			events.push({
				event,
				open: state.open,
				playing: state.playing,
				rate: state.format?.rate,
				channels: state.format?.channels,
			});
		},
	});

	assert.equal(host.capturing, false);
	assert.deepEqual(host.captureStats, { opens: 0, starts: 0, stops: 0, frames: 0, silentFrames: 0 });

	host.markOpen();
	assert.equal(host.captureStats.opens, 1);

	host.markStart();
	assert.equal(host.capturing, true);
	assert.equal(host.captureStats.starts, 1);

	// Empty buffer is ignored.
	host.capture(new Uint8Array(0));
	assert.equal(host.captureStats.frames, 0);

	// 8 bytes = 2 stereo s16le frames, non-silent.
	const signal = new Uint8Array([1, 0, 2, 0, 3, 0, 4, 0]);
	host.capture(signal);
	assert.equal(host.captureStats.frames, 2);
	assert.equal(host.captureStats.silentFrames, 0);

	// 12 bytes = 3 stereo s16le frames, all-zero silence.
	host.capture(new Uint8Array(12));
	assert.equal(host.captureStats.frames, 5);
	assert.equal(host.captureStats.silentFrames, 3);

	host.markStop();
	assert.equal(host.capturing, false);
	assert.equal(host.captureStats.stops, 1);

	// Implicit start on capture when stopped.
	host.capture(signal);
	assert.equal(host.capturing, true);
	assert.equal(host.captureStats.starts, 2);
	assert.equal(host.captureStats.frames, 7);

	host.close();
	assert.equal(host.capturing, false);

	assert.deepEqual(
		events.map((e) => e.event),
		["open", "start", "stop", "start", "close"],
	);
});

test("SoundInHost invokes legacy onChunk callback with PCM and state", () => {
	const received: Array<{ len: number; rate: number }> = [];
	const host = new SoundInHost((pcm, state) => {
		received.push({ len: pcm.length, rate: state.rate });
	});
	host.capture(new Uint8Array([5, 6, 7, 8]));
	assert.deepEqual(received, [{ len: 4, rate: 48000 }]);
});

test("bootWithRuntime wires soundIn to runtime.soundDevice even without opts.sound", async () => {
	let capturedOpts: {
		onCaptureEvent?: (event: string, fmt?: { rate?: number; channels?: number; format?: "s16le" | "u8" }) => void;
		onCapturePcm?: (fmt: unknown, pcm: Uint8Array) => void;
	} | undefined;

	const runtime: KernelRuntimeModule = {
		soundDevice: (opts) => {
			capturedOpts = opts as typeof capturedOpts;
			return { kind: "fake-sound" };
		},
		bootMachine: async () => {
			let resolveClosed!: () => void;
			const closed = new Promise<void>((r) => {
				resolveClosed = r;
			});
			return {
				closed,
				shutdown: async () => {
					resolveClosed();
				},
			};
		},
	};

	const soundIn = new SoundInHost(true);
	const handle = await bootWithRuntime(
		runtime,
		{ soundIn: true },
		new MountManager(),
		createCodeArenaBridge(false),
		() => {},
		() => {},
		{ soundIn },
	);

	assert.ok(capturedOpts, "runtime.soundDevice should be installed when opts.soundIn is enabled");
	capturedOpts!.onCaptureEvent?.("open", { rate: 44100, channels: 2, format: "s16le" });
	capturedOpts!.onCaptureEvent?.("start");
	capturedOpts!.onCapturePcm?.(undefined, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
	capturedOpts!.onCapturePcm?.(undefined, new Uint8Array(8));
	capturedOpts!.onCaptureEvent?.("stop");
	capturedOpts!.onCaptureEvent?.("close");

	assert.equal(soundIn.state.rate, 44100);
	assert.equal(soundIn.capturing, false);
	assert.deepEqual(soundIn.captureStats, {
		opens: 1,
		starts: 1,
		stops: 1,
		frames: 4,
		silentFrames: 2,
	});

	await handle.shutdown?.();
});

test("KernelInstance exposes live SoundInHost stats", async () => {
	const vm = new KernelInstance(
		{
			name: "test",
			defaultMemoryMiB: () => 64,
		},
		{ soundIn: true },
		0,
	);
	assert.ok(vm.soundIn, "vm.soundIn should be defined");
	assert.ok(vm.soundIn instanceof SoundInHost, "vm.soundIn should be backed by SoundInHost");

	const host = vm.soundIn as SoundInHost;
	host.markOpen();
	host.markStart();
	host.capture(new Uint8Array([10, 0, 20, 0]));
	host.capture(new Uint8Array(8));
	host.markStop();

	const stats = vm.stats();
	assert.deepEqual(stats.soundIn, {
		opens: 1,
		starts: 1,
		stops: 1,
		frames: 3,
		silentFrames: 2,
	});

	await vm.stop();
});
