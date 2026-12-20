// SPDX-License-Identifier: MIT
// Compatibility tests for the wasys unkernel-compatible display frame
// conversion, web audio worklet sink and serial backend/device edges,
// mirroring scenarios of the upstream unkernel test suite (test/display.test.ts,
// test/audio.test.ts, and the device-level parts of test/serial.test.ts) that
// the existing wasys suites do not cover. No kernel: stand-ins for the
// AudioWorkletGlobalScope and framebuffers played by the test.
//
//   node --test test/unkernel-display-audio-serial-compat.test.ts
import test from "node:test";
import assert from "node:assert/strict";

import { DisplayHost, FOURCC_ARGB8888, FOURCC_XRGB8888, xrgbToRgba } from "../src/core/devices.ts";
import {
	FakeSerialBackend,
	SerialHost,
	decodeSerialConfig,
	encodeSerialConfig,
} from "../src/core/index.ts";
import { AUDIO_WORKLET } from "../src/web.ts";

const enc = new TextEncoder();
const RATE = 48000;
const QUANTUM = 128;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
/** FakeSerialBackend.read() blocks while no data waits; never hang on it. */
async function tryRead(b: FakeSerialBackend, ms = 1000): Promise<Uint8Array | null | "timeout"> {
	return Promise.race([b.read(), tick(ms).then(() => "timeout" as const)]);
}

// ---------------------------------------------------------------------------
// display: framebuffer to RGBA
// ---------------------------------------------------------------------------

/** Packed XRGB8888 pixels with distinct channels, and their RGBA. */
function pattern(width: number, height: number, buffer?: ArrayBufferLike, offset = 0): { input: Uint8Array; expected: Uint8ClampedArray } {
	const n = width * height * 4;
	const input = new Uint8Array(buffer ?? new ArrayBuffer(n), offset, n);
	const expected = new Uint8ClampedArray(n);
	for (let i = 0; i < n; i += 4) {
		input[i] = (i >>> 2) & 255;
		input[i + 1] = (i >>> 6) & 255;
		input[i + 2] = (i >>> 12) & 255;
		input[i + 3] = (i >>> 3) & 255;
		expected[i] = input[i + 2]!;
		expected[i + 1] = input[i + 1]!;
		expected[i + 2] = input[i]!;
		expected[i + 3] = 255;
	}
	return { input, expected };
}

test("display: packed framebuffer conversion covers a scratch boundary, tail pixels and in-place output", () => {
	// 1025 x 257 pixels: several times the 64 KiB SIMD scratch, and not a multiple of 4.
	const width = 1025, height = 257;
	const { input, expected } = pattern(width, height);
	assert.deepEqual(xrgbToRgba(input, width, height), expected);
	const out = new Uint8ClampedArray(input.buffer);
	assert.equal(xrgbToRgba(input, width, height, out), out);
	assert.deepEqual(out, expected);
});

test("display: conversion from a shared buffer at an offset, into a reused output at an offset; small frames take the scalar loop", () => {
	const width = 1023, height = 515;
	const { input, expected } = pattern(width, height, new SharedArrayBuffer(width * height * 4 + 32), 12);
	const out = new Uint8ClampedArray(new ArrayBuffer(expected.length + 16), 8, expected.length).fill(7);
	assert.equal(xrgbToRgba(input, width, height, out), out);
	assert.deepEqual(out, expected);
	const small = pattern(31, 3);
	assert.deepEqual(xrgbToRgba(small.input, 31, 3), small.expected);
});

test("display: readRGBA() converts packed and padded rows in both pixel formats", () => {
	for (const format of [FOURCC_XRGB8888, FOURCC_ARGB8888]) for (const pad of [0, 12]) {
		const width = 1027, height = 300, stride = width * 4 + pad;
		const { input, expected } = pattern(width, height);
		if (format === FOURCC_ARGB8888) {
			for (let i = 3; i < expected.length; i += 4) expected[i] = input[i]!;
		}
		const px = new Uint8Array(stride * height - pad);
		for (let y = 0; y < height; y++) px.set(input.subarray(y * width * 4, (y + 1) * width * 4), y * stride);
		const display = new DisplayHost({ memory: () => new WebAssembly.Memory({ initial: 1 }) });
		display.setScanout({ mode: { width, height, stride, format }, pixels: () => px });
		const out = new Uint8ClampedArray(expected.length);
		const frame = display.readRGBA(out);
		assert.ok(frame, `pad ${pad}`);
		assert.equal(frame.data, out);
		assert.deepEqual([frame.width, frame.height], [width, height]);
		assert.deepEqual(frame.data, expected, `format ${format}, pad ${pad}`);
	}
});

// ---------------------------------------------------------------------------
// audio: the Web Audio worklet source without a browser
// ---------------------------------------------------------------------------

type Msg = { t: string; d?: Float32Array; ch?: number; rate?: number; keep?: boolean };

interface Processor {
	port: { onmessage: ((e: { data: Msg }) => void) | null; postMessage: (m: unknown) => void };
	sec: number;
	avg: number;
	underruns: number;
	dropped: number;
	process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

function worklet(sampleRate = RATE): { p: Processor; send: (m: Msg) => void; render: (quanta?: number, right?: boolean) => Float32Array; reports: unknown[] } {
	const reports: unknown[] = [];
	let Cls: (new () => Processor) | undefined;
	class Base {
		port = { onmessage: null, postMessage: (m: unknown) => { reports.push(m); } };
	}
	new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", AUDIO_WORKLET)(
		Base, (_: string, c: new () => Processor) => { Cls = c; }, sampleRate);
	const p = new Cls!();
	return {
		p, reports,
		send: (m: Msg) => p.port.onmessage!({ data: m }),
		render(quanta = 1, right = false) {
			const all = new Float32Array(quanta * QUANTUM);
			for (let i = 0; i < quanta; i++) {
				const L = new Float32Array(QUANTUM), R = new Float32Array(QUANTUM);
				p.process([], [[L, R]]);
				all.set(right ? R : L, i * QUANTUM);
			}
			return all;
		},
	};
}

const mono = (seconds: number, value: number, rate = RATE): Float32Array => new Float32Array(Math.round(seconds * rate)).fill(value);
const pcm = (seconds: number, value: number, keep = false, rate = RATE): Msg => ({ t: "pcm", d: mono(seconds, value, rate), ch: 1, rate, keep });
const quantaOf = (seconds: number): number => Math.ceil(seconds * RATE / QUANTUM);

test("audio worklet: starts once 60 ms are queued", () => {
	const w = worklet();
	w.send(pcm(0.05, 0.5));
	assert.equal(w.render()[0], 0);
	w.send(pcm(0.02, 0.5));
	assert.equal(w.render()[0], 0.5);
});

test("audio worklet: a short stream that ended plays out without an underrun", () => {
	const w = worklet();
	w.send(pcm(0.02, 0.5));
	w.send({ t: "end" });
	const out = w.render(quantaOf(0.1));
	const played = out.filter((v) => v !== 0).length;
	assert.ok(Math.abs(played - 0.02 * RATE) <= 20, `${played} frames`);
	assert.equal(w.p.underruns, 0);
});

test("audio worklet: running dry while the stream plays is an underrun", () => {
	const w = worklet();
	w.send(pcm(0.07, 0.5));
	w.render(quantaOf(0.1));
	assert.equal(w.p.underruns, 1);
});

test("audio worklet: live chunks over 300 ms drop the oldest", () => {
	const w = worklet();
	for (let i = 0; i < 29; i++) w.send(pcm(0.01, 0.5));
	assert.equal(w.p.dropped, 0);
	w.send(pcm(0.015, 0.5));
	assert.ok(w.p.sec <= 0.061, `${w.p.sec}`);
	assert.ok(w.p.dropped > 0);
});

test("audio worklet: held audio is kept whole, at its own pace", () => {
	const w = worklet();
	for (let i = 0; i < 200; i++) w.send(pcm(0.01, 0.5, true));
	w.send({ t: "end" });
	assert.ok(Math.abs(w.p.sec - 2) < 1e-6);
	const played = w.render(quantaOf(2.2)).filter((v) => v !== 0).length;
	assert.ok(Math.abs(played - 2 * RATE) <= 2, `${played} frames`);
	assert.equal(w.p.dropped, 0);
	assert.equal(w.p.underruns, 0);
});

test("audio worklet: a live chunk cuts held audio off, then starts as any stream", () => {
	const w = worklet();
	for (let i = 0; i < 200; i++) w.send(pcm(0.01, 0.5, true));
	w.render(10);
	w.send(pcm(0.01, 0.25));
	assert.ok(Math.abs(w.p.sec - 0.01) < 1e-6, `${w.p.sec}`);
	assert.equal(w.render()[0], 0);
	w.send(pcm(0.06, 0.25));
	assert.equal(w.render()[0], 0.25);
});

test("audio worklet: the end of held audio, up to 300 ms, plays before a live chunk", () => {
	const w = worklet();
	for (let i = 0; i < 20; i++) w.send(pcm(0.01, 0.5, true));
	w.send(pcm(0.01, 0.25));
	assert.equal(w.p.dropped, 0);
	assert.equal(w.render()[0], 0.5);
});

test("audio worklet: stereo, and mono on both channels", () => {
	const w = worklet();
	w.send({ t: "pcm", d: Float32Array.from({ length: 9600 }, (_, i) => (i % 2 ? 0.25 : 0.5)), ch: 2, rate: RATE });
	assert.equal(w.render()[0], 0.5);
	assert.equal(w.render(1, true)[0], 0.25);
	const m = worklet();
	m.send(pcm(0.1, 0.5));
	assert.equal(m.render(1, true)[0], 0.5);
});

test("audio worklet: resamples to the context's rate and reports every 100 ms", () => {
	const w = worklet();
	w.send(pcm(0.2, 0.5, true, 24000));
	w.send({ t: "end" });
	const played = w.render(quantaOf(0.4)).filter((v) => v !== 0).length;
	assert.ok(Math.abs(played - 0.2 * RATE) <= 4, `${played} frames`);
	assert.equal(w.reports.length, 3);
});

test("audio worklet: steers a live queue towards its target by at most 1%", () => {
	const w = worklet();
	for (let i = 0; i < 25; i++) w.send(pcm(0.01, 0.5));
	w.p.avg = 0.25;
	const before = w.p.sec;
	w.render(38); // 101 ms
	const ratio = (before - w.p.sec) / ((38 * QUANTUM / RATE));
	assert.ok(ratio > 1.005 && ratio < 1.0101, `${ratio}`);
});

// ---------------------------------------------------------------------------
// serial: the backend and device edges without a kernel
// ---------------------------------------------------------------------------

test("serial: the loopback backend echoes writes to reads; holdWrites orders the loopback", async () => {
	const b = new FakeSerialBackend();
	const cfg0 = decodeSerialConfig(115200, encodeSerialConfig({ dataBits: 8, stopBits: 1, parity: "none", flowControl: "none" }));
	await b.open(cfg0);
	assert.deepEqual(b.config, cfg0);
	const echo = "loopback!";
	await b.write(enc.encode(echo));
	assert.deepEqual(b.written(), enc.encode(echo), "writes are recorded as they are made");
	const got = await tryRead(b);
	assert.deepEqual(got, enc.encode(echo), "loopback: the write comes back as a read");
	// Held writes record their bytes at call time, but reach the loopback only on release.
	b.holdWrites();
	const first = b.write(enc.encode("first"));
	const second = b.write(enc.encode("second"));
	assert.deepEqual(b.written(), enc.encode("loopback!firstsecond"), "the bytes were taken when written");
	b.releaseWrites();
	await Promise.all([first, second]);
	const a = await tryRead(b), c = await tryRead(b);
	assert.deepEqual(
		[Buffer.from(a as Uint8Array).toString(), Buffer.from(c as Uint8Array).toString()].sort(),
		["first", "second"],
		"released writes arrive as two chunks",
	);
	await b.close();
});
test("serial: a failed open reports its error name; inject() surfaces receive errors on read; setInputs merges", async () => {
	const b = new FakeSerialBackend();
	const cfg = decodeSerialConfig(115200, encodeSerialConfig({ dataBits: 8, stopBits: 1, parity: "none", flowControl: "none" }));
	b.failNextOpen("InvalidStateError");
	await assert.rejects(b.open(cfg), (e: unknown) => (e as Error).name === "InvalidStateError");
	await b.open(cfg);
	assert.equal(b.isOpen, true);
	assert.deepEqual(b.config, cfg);
	// Receive errors: injected error names surface one per read, in order, then the data.
	for (const e of ["BreakError", "FramingError", "ParityError", "BufferOverrunError"]) {
		b.inject(e);
		await assert.rejects(b.read(), (x: unknown) => (x as Error).name === e, e);
	}
	b.feed("after");
	const chunk = await tryRead(b);
	assert.ok(chunk !== "timeout", "the data after the errors is readable");
	assert.deepEqual(chunk, enc.encode("after"));
	// Input signals: setInputs merges, unmentioned inputs keep their value.
	b.setInputs({ clearToSend: true, ringIndicator: true });
	assert.equal(b.inputs.clearToSend, true);
	assert.equal(b.inputs.dataSetReady, false);
	b.setInputs({ clearToSend: false });
	assert.equal(b.inputs.clearToSend, false);
	await b.close();
	assert.equal(b.isOpen, false);
});
test("serial: an unplug ends reads with NetworkError, tells the listener, and a new backend reattaches in the slot", async () => {
	const b = new FakeSerialBackend({ loopback: false });
	const cfg = decodeSerialConfig(9600, encodeSerialConfig({ dataBits: 8, stopBits: 1, parity: "none", flowControl: "none" }));
	await b.open(cfg);
	let lost = 0;
	const off = b.listen(() => lost++);
	// A read parked when the device is unplugged rejects with NetworkError.
	const pending = b.read();
	b.unplug();
	await assert.rejects(pending, (e: unknown) => (e as Error).name === "NetworkError");
	assert.equal(lost, 1, "the listener hears the unplug");
	off();
	b.unplug();
	assert.equal(lost, 1, "an unsubscribed listener hears nothing");
	// After an unplug, opens fail until a fresh backend takes the slot.
	await assert.rejects(b.open(cfg), (e: unknown) => (e as Error).name === "NetworkError");

	const host = new SerialHost({ enabled: true, ports: 1, send: () => {} });
	const fresh = new FakeSerialBackend({ loopback: false });
	assert.equal(host.attach(fresh, 0), 0);
	assert.equal(host.backend(0), fresh);
	// The guest opens the port: the host opens the backend with the config after its debounce.
	host.receive({ op: "open", port: 0, gen: 1 });
	host.receive({ op: "config", port: 0, baud: 9600, cfg: encodeSerialConfig({ dataBits: 8, stopBits: 1, parity: "none", flowControl: "none" }) });
	const t0 = Date.now();
	while (!fresh.isOpen && Date.now() - t0 < 2000) await tick(20);
	assert.equal(fresh.isOpen, true, "the host opened the backend for the guest");
	assert.deepEqual(fresh.config?.baudRate, 9600);
	await host.detach(0);
	const t1 = Date.now();
	while (fresh.isOpen && Date.now() - t1 < 2000) await tick(20);
	assert.equal(fresh.isOpen, false, "the host hung the port up on detach");
	const again = new FakeSerialBackend({ loopback: false });
	assert.equal(host.attach(again, 0), 0, "the slot takes a new backend");
	assert.equal(host.backend(0), again);
	host.receive({ op: "open", port: 0, gen: 2 });
	const t2 = Date.now();
	while (!again.isOpen && Date.now() - t2 < 2000) await tick(20);
	assert.equal(again.isOpen, true, "the reopened slot drives its new backend");
	await again.close();
	host.shutdown();
});
test("serial: config words round-trip with the baud baked in; the host bounds its slots", () => {
	for (const baud of [300, 9600, 115200, 1500000, 250000]) {
		const cfg = { dataBits: 8 as const, stopBits: 1 as const, parity: "none" as const, flowControl: "none" as const };
		assert.deepEqual(decodeSerialConfig(baud, encodeSerialConfig(cfg)), { baudRate: baud, ...cfg });
	}
	for (const cfg of [
		{ dataBits: 7 as const, stopBits: 2 as const, parity: "odd" as const, flowControl: "hardware" as const },
		{ dataBits: 8 as const, stopBits: 1 as const, parity: "even" as const, flowControl: "none" as const },
		{ dataBits: 5 as const, stopBits: 1 as const, parity: "none" as const, flowControl: "none" as const },
	]) {
		const word = encodeSerialConfig(cfg);
		const back = decodeSerialConfig(115200, word);
		assert.deepEqual([back.dataBits, back.stopBits, back.parity, back.flowControl], [cfg.dataBits, cfg.stopBits, cfg.parity, cfg.flowControl]);
	}
	const host = new SerialHost({ enabled: true, ports: 2, send: () => {} });
	assert.equal(host.ports, 2);
	assert.equal(host.states.length, 2);
	assert.throws(() => host.attach(new FakeSerialBackend({ loopback: false }), 5), /no slot 5/, "no slot past the ports");
	assert.equal(host.attach(new FakeSerialBackend({ loopback: false }), 0), 0);
	assert.equal(host.attach(new FakeSerialBackend({ loopback: false }), 1), 1);
	assert.throws(() => host.attach(new FakeSerialBackend({ loopback: false }), 1), /has a backend attached/, "a taken slot refuses a second backend");
	host.shutdown();
});
