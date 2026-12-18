import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	ConsoleRing,
	ConsoleRingReader,
	DRM_FORMATS,
	KwsndHost,
	SOUND_FORMAT_S16_LE,
	VIRGL_CAPSETS,
	VirtioGpu,
	VirtioHost,
	WavSink,
	alignDown,
	alignUp,
	cliSound,
	cliSoundIn,
	encodeVkFrame,
	fitGpuSize,
	makeEdid,
	newConsoleRing,
	newVkRendererStats,
	pruneDeadBindings,
	readFd,
	readWavMono,
	samplesSource,
	toneSource,
} from "../src/node.ts";
import { AUDIO_WORKLET, CAPTURE_WORKLET, createAudioIn, createAudioOut } from "../src/web.ts";

test("Unkernel MIT ConsoleRing round-trips batches over SharedArrayBuffer", () => {
	const sab = newConsoleRing();
	const writer = new ConsoleRing(sab);
	const batches: Uint8Array[] = [];
	const reader = new ConsoleRingReader(writer, (b) => batches.push(new Uint8Array(b.bytes)));
	const payload = new TextEncoder().encode("hello-console-ring");
	assert.equal(writer.tryWrite(payload, 0, payload.length), true);
	assert.equal(reader.take(), true);
	assert.equal(batches.length, 1);
	assert.equal(new TextDecoder().decode(batches[0]), "hello-console-ring");
});

test("Unkernel MIT VirtioHost, VirtioGpu, and Virgl capsets", () => {
	const size = fitGpuSize({ width: 1024, height: 768 });
	assert.equal(size.width, 1024);
	assert.equal(size.height, 768);
	const edid = makeEdid({ width: 800, height: 600 });
	assert.equal(edid.length, 128);
	// Standard VESA EDID header: 00 ff ff ff ff ff ff 00
	assert.deepEqual([...edid.subarray(0, 8)], [0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00]);
	assert.ok(VIRGL_CAPSETS.length > 0);
	assert.equal(typeof VirtioHost, "function");
	assert.equal(typeof VirtioGpu, "function");
});

test("Unkernel MIT vk-host helpers and DRM format table", () => {
	assert.equal(alignUp(13, 16), 16);
	assert.equal(alignDown(31, 16), 16);
	const stats = newVkRendererStats();
	assert.equal(stats.presents, 0);
	assert.ok(DRM_FORMATS[0x34325258]); // XR24
	const pkt = encodeVkFrame({ op: "ping" }, new Uint8Array([1, 2, 3, 4]));
	assert.ok(pkt.byteLength > 8);
	const pruned = pruneDeadBindings({
		wgsl: "@group(0) @binding(0) var<uniform> u0: vec4<f32>; @group(0) @binding(2) var<uniform> u1: vec4<f32>; fn main() { let a = u0; if false { let b = u1; } }",
		bindings: [
			{ set: 0, binding: 0, group: 0, wgslBinding: 0, kind: "uniform", storage: false },
			{ set: 0, binding: 1, group: 0, wgslBinding: 2, kind: "uniform", storage: false },
		],
		varyings: [],
	});
	assert.equal(pruned.bindings.length, 1);
	assert.equal(pruned.bindings[0]!.binding, 0);
});

test("Unkernel MIT KwsndHost, WavSink, toneSource, readWavMono, readFd, and web audio", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wasys-sound-"));
	try {
		const wavPath = path.join(tmpDir, "out.wav");
		const sink = new WavSink(wavPath, () => {});
		const fmt = { rate: 16000, channels: 1, format: SOUND_FORMAT_S16_LE, frameBytes: 2 };
		sink.onState?.({ open: true, playing: true, format: fmt }, "start");
		const pcm = new Uint8Array(160 * 2);
		const dv = new DataView(pcm.buffer);
		for (let i = 0; i < 160; i++) dv.setInt16(i * 2, (i % 32) * 500, true);
		sink.onChunk({ format: fmt, data: pcm, frames: 160 });
		sink.close();

		const wav = readWavMono(wavPath);
		assert.equal(wav.rate, 16000);
		assert.equal(wav.samples.length, 160);

		const src = samplesSource(wav.rate, wav.samples);
		const outBuf = new Float32Array(64);
		assert.equal(src.read?.(outBuf, wav.rate), 64);

		const tone = toneSource(440, 0.25);
		assert.equal(tone.read?.(outBuf, 48000), 64);

		const fh = await fs.open(wavPath, "r");
		try {
			const hdr = new Uint8Array(4);
			readFd(fh.fd, 0, [hdr]);
			assert.equal(new TextDecoder().decode(hdr), "RIFF");
		} finally {
			await fh.close();
		}

		assert.ok(cliSound(undefined, true, () => {}).option);
		assert.ok(cliSoundIn(undefined, true, () => {}).option);
		assert.equal(typeof KwsndHost, "function");
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}

	assert.ok(AUDIO_WORKLET.includes("registerProcessor"));
	assert.ok(CAPTURE_WORKLET.includes("registerProcessor"));
	const aOut = createAudioOut();
	assert.equal(aOut.state, "idle");
	const aIn = createAudioIn();
	assert.equal(aIn.state, "idle");
});
