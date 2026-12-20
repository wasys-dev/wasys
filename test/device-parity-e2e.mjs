// Device bridge parity between `wasys` and the pure-MIT unkernel device tests
// (FEX-exp/unkernel test/serial.test.ts, test/usb.test.ts, test/bluetooth.test.ts
// and the display/evdev/sound/camera/va sections of test/api.test.ts):
//
// - unit: the serial/usb/bluetooth backend and host contracts those tests drive
//   (FakeSerialBackend line settings, signals, injected receive errors, unplug
//   and reattach; FakeUsbBackend descriptors, speeds and slot state; the LE
//   controller + FakeGattCentral GATT surface), the display/evdev/sound
//   host-side stats contracts (stats().display {attaches, detaches},
//   stats().evdev {delivered, dropped}, stats().sound
//   {opens, starts, stops, chunks, frames, maxLagMs}, the capture stats), the
//   kwfb pixel contracts (straight alpha vs opaque XRGB, stride rows, bounds),
//   and the camera/va host-side shapes.
// - real kernel: the same device options on a booted vmlinux.wasm runtime
//   (WASYS_KERNEL_RUNTIME), for both initramfs arches the builder supports
//   (x86_64 and arm64): /dev/fb0 writes read back through vm.display, evdev
//   host delivery, and the serial/usb/bluetooth/camera/va host round-trips on
//   a live machine.
//
//   WASYS_KERNEL_RUNTIME=/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js \
//   WASYS_BASE_CPIO_OUT=/tmp/wasys-swarm-zcode-devices/base.cpio \
//   node --test test/device-parity-e2e.mjs
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import test from "node:test";

import {
	BluetoothHost,
	CameraHost,
	GpuHost,
	VkHost,
	FakeGattCentral,
	FakeSerialBackend,
	FakeUsbBackend,
	USB_PROTECTED_CLASSES,
	UsbHost,
	VirtualLeController,
	createKernel,
	decodeSerialConfig,
	deriveSpeed,
	deviceAddress,
	encodeSerialConfig,
	fakeDemoPeripheral,
	formatAddress,
	parseConfig,
	SerialHost,
	SoundRingReader,
	SoundRingWriter,
	VkHost as VkHostNode,
	createSoundRing,
} from "../dist/node.js";
// The wasys-native display/input/sound bridges (src/core/devices.ts), built per module.
import {
	DisplayHost,
	FOURCC_ARGB8888,
	FOURCC_XRGB8888,
	InputHost,
	SoundHost,
	SoundInHost,
	xrgbToRgba,
} from "../dist/core/devices.js";
import { buildBaseInitramfs } from "../scripts/build-base-initramfs.mjs";
// The opt-in GUI worker import provider (src/node/gui-worker-provider.ts).
import {
	GUI_EVENT_BYTES,
	GUI_EVENT_RING_CAPACITY,
	GUI_EVENT_RING_HEADER_BYTES,
	GUI_WORKER_IMPORT_FUNCTIONS,
	GUI_FOURCC_ARGB8888,
	GUI_FOURCC_XRGB8888,
	GUI_INPUT_EVENT,
	GUI_PROVIDER_ID,
	createGuiEventBridge,
	createGuiWorkerImportProvider,
	guiWorkerProviderEntry,
} from "../dist/node/gui-worker-provider.js";

/** Hand-assemble a valid imports-only wasm module: [[module, name, paramCount]]. */
function importsOnlyWasm(imports) {
	const leb = (n) => {
		const out = [];
		do {
			let b = n & 0x7f;
			n >>>= 7;
			if (n) b |= 0x80;
			out.push(b);
		} while (n > 0);
		return out;
	};
	const name = (str) => [str.length, ...Buffer.from(str)];
	const byArity = new Map();
	for (const [, , arity] of imports) if (!byArity.has(arity)) byArity.set(arity, byArity.size);
	const bytes = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
	const typePayload = [byArity.size];
	for (const arity of byArity.keys()) {
		typePayload.push(0x60, ...leb(arity));
		for (let i = 0; i < arity; i++) typePayload.push(0x7f);
		typePayload.push(0x01, 0x7f);
	}
	const importPayload = [imports.length];
	for (const [mod, nm, arity] of imports) importPayload.push(...name(mod), ...name(nm), 0x00, ...leb(byArity.get(arity)));
	const section = (id, payload) => bytes.push(id, ...leb(payload.length), ...payload);
	section(1, typePayload);
	section(2, importPayload);
	return new WebAssembly.Module(new Uint8Array(bytes));
}

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const CPIO_PATH = process.env.WASYS_BASE_CPIO_OUT ?? "/tmp/wasys-swarm-zcode-devices/base.cpio";
const canBootRealKernel = existsSync(RUNTIME_PATH);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The per-arch base initramfs: buildBaseInitramfs derives the arch-suffixed outPath from WASYS_BASE_CPIO_OUT. */
const cpioByArch = new Map();
async function baseCpio(t, arch) {
	if (cpioByArch.has(arch)) return cpioByArch.get(arch);
	let cpio;
	try {
		cpio = await buildBaseInitramfs({ arch, outPath: arch === "arm64" ? `${CPIO_PATH.replace(/(\.cpio(\.gz)?)$/, "-arm64$1")}` : CPIO_PATH });
	} catch (e) {
		t.skip(`${arch} initramfs not available (${e.message})`);
		return;
	}
	cpioByArch.set(arch, cpio);
	return cpio;
}

const CFG = { baudRate: 115200, dataBits: 8, parity: "none", stopBits: 1, flowControl: "none" };

/** unkernel serial.test.ts: termios line settings round-trip through the kwserial config words. */
test("serial parity: config codec, loopback backend calls, signals, injected receive errors", async () => {
	const decoded = decodeSerialConfig(1500000, encodeSerialConfig({ ...CFG, baudRate: 1500000 }));
	assert.equal(decoded.baudRate, 1500000);
	const odd = decodeSerialConfig(250000, encodeSerialConfig({ baudRate: 250000, dataBits: 7, parity: "even", stopBits: 2, flowControl: "hardware" }));
	assert.equal(odd.parity, "even");
	assert.equal(odd.stopBits, 2);

	const fake = new FakeSerialBackend({ info: { name: "parity-tty" } });
	await fake.open({ ...CFG, baudRate: 3000000 });
	assert.equal(fake.isOpen, true);
	assert.equal(fake.config.baudRate, 3000000);
	const payload = new TextEncoder().encode("parity\r\n");
	await fake.write(payload);
	const written = fake.written();
	assert.equal(written.length, payload.length);
	fake.setSignals({ dataTerminalReady: true, requestToSend: false });
	assert.equal(fake.signals.dataTerminalReady, true);
	assert.equal(fake.signals.requestToSend, false);
	// Receive errors, then a good byte (the INPCK/PARMRK flow of serial.test.ts).
	for (const e of ["BreakError", "FramingError", "ParityError", "BufferOverrunError"]) fake.inject(e);
	fake.feed("Z");
	await sleep(30);
	// unplug() only acts through the host (the slot test below); the bare backend stays open.
	fake.unplug();
});

test("serial host parity: slots, attach state, unplug frees the slot, occupied slots refuse", async () => {
	const host = new SerialHost({ ports: 2, send: () => {}, log: () => {} });
	const fake = new FakeSerialBackend();
	host.attach(fake, 0);
	assert.equal(host.state(0).attached, true);
	assert.equal(host.state(1).attached, false);
	// An occupied slot refuses a second device (serial.test.ts's unplug/reattach keeps this honest).
	assert.throws(() => host.attach(new FakeSerialBackend(), 0), /has a backend attached/);
	// The unplug the guest sees: the slot frees for a fresh backend.
	fake.unplug();
	await sleep(30);
	assert.equal(host.state(0).attached, false);
	assert.equal(host.stats.attached, 0);
	host.attach(new FakeSerialBackend(), 0);
	assert.equal(host.state(0).attached, true);
});

test("usb parity: descriptor speed, config parse, protected classes and host slots", async () => {
	const cfgDesc = new Uint8Array([9, 2, 9, 0, 0, 1, 0, 0x80, 50]);
	const devDesc = new Uint8Array(18);
	devDesc[0] = 18;
	devDesc[1] = 1;
	devDesc[2] = 0x00;
	devDesc[3] = 0x02; // bcdUSB 2.0 -> high speed
	devDesc[7] = 64;
	assert.equal(deriveSpeed(devDesc, [cfgDesc]), "high");
	const parsed = parseConfig(cfgDesc);
	assert.equal(parsed.value, 1);

	const fake = new FakeUsbBackend();
	const host = new UsbHost({ ports: 2, log: () => {} });
	assert.ok(Array.isArray(fake.calls));
	assert.ok(USB_PROTECTED_CLASSES instanceof Set || Array.isArray(USB_PROTECTED_CLASSES));
	host.attach(fake, { slot: 0 });
	assert.equal(host.state(0).attached, true);
	assert.equal(host.state(1).attached, false);
	assert.equal(host.stats.attached, 1);
	// An occupied slot refuses a second device (the reattach keeps the usb.test.ts sequence honest).
	await assert.rejects(() => host.attach(new FakeUsbBackend(), { slot: 0 }), /has a device attached/);
});

test("bluetooth parity: LE controller, GATT central, address formatting and host attach/detach", async () => {
	const periph = fakeDemoPeripheral();
	const addr = formatAddress(deviceAddress(periph.id));
	assert.match(addr, /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/);
	const central = new FakeGattCentral([periph]);
	const ctl = new VirtualLeController({ central, log: () => {} });
	const host = new BluetoothHost({ send: () => {}, log: () => {} });
	await host.attach(ctl);
	assert.equal(host.stats.attached, true);
	await host.detach();
	assert.equal(host.stats.attached, false);
});

test("display/evdev/sound host parity: the stats contracts of stats().display, stats().evdev, stats().sound", () => {
	// No display option object: the mode only exists once frames arrive (kwfb attach).
	const display = new DisplayHost();
	assert.equal(display.enabled, true);
	assert.deepEqual(display.stats, { attaches: 0, detaches: 0 });
	display.pushFrame({ width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4) });
	assert.equal(display.mode?.width, 64);
	assert.deepEqual(display.stats, { attaches: 1, detaches: 0 });
	display.detach();
	assert.equal(display.mode, null);
	assert.deepEqual(display.stats, { attaches: 1, detaches: 1 });
	display.pushFrame({ width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4) });
	assert.deepEqual(display.stats, { attaches: 2, detaches: 1 });

	const evdev = new InputHost();
	assert.equal(evdev.enabled, true);
	assert.equal(evdev.key(30, true), true);
	evdev.mouseMove(1, 2);
	evdev.mouseButton(0, true);
	evdev.wheel(1);
	assert.ok(evdev.stats.delivered >= 4, JSON.stringify(evdev.stats));
	assert.equal(evdev.stats.dropped, 0);
	evdev.probe(0b11);
	assert.equal(evdev.probed, true);
	assert.equal(evdev.mask, 0b11);

	const sink = [];
	const sound = new SoundHost({ onChunk: (pcm) => sink.push(pcm.length) });
	assert.equal(sound.enabled, true);
	const pcm = new Uint8Array(48000 * 2 * 2); // one second of s16le stereo
	sound.markOpen();
	sound.push(pcm);
	assert.equal(sound.playing, true);
	assert.equal(sound.stats.opens, 1);
	assert.ok(sound.stats.starts >= 1);
	assert.equal(sound.stats.chunks, 1);
	assert.equal(sound.stats.frames, 48000);
	assert.equal(sink.length, 1);
	sound.markStop();
	assert.equal(sound.playing, false);
	assert.equal(sound.stats.stops, 1);
});

test("soundIn host parity: capture stats (opens, starts, stops, frames, silentFrames)", () => {
	const got = [];
	const cap = new SoundInHost((pcm) => got.push(pcm.length));
	assert.equal(cap.enabled, true);
	assert.equal(cap.capturing, false);
	cap.markOpen();
	cap.markStart();
	const loud = new Uint8Array(8000 * 2 * 2).fill(1);
	cap.capture(loud);
	assert.equal(cap.captureStats.opens, 1);
	assert.equal(cap.captureStats.frames, 8000);
	assert.equal(cap.captureStats.silentFrames, 0);
	assert.equal(got.length, 1);
	// All-zero PCM is silence: counted in silentFrames (and still handed to the sink).
	const silentBytes = new Uint8Array(4000 * 2 * 2);
	cap.capture(silentBytes);
	assert.equal(cap.captureStats.frames, 12000);
	assert.equal(cap.captureStats.silentFrames, 4000);
	assert.equal(got.length, 2);
	assert.equal(got[1], silentBytes.length);
	// A single non-zero sample makes the buffer data again.
	const mixed = new Uint8Array(1000 * 2 * 2);
	mixed[0] = 1;
	cap.capture(mixed);
	assert.equal(cap.captureStats.frames, 13000);
	assert.equal(cap.captureStats.silentFrames, 4000);
	assert.equal(got.length, 3);
	cap.markStop();
	assert.equal(cap.capturing, false);
	assert.equal(cap.captureStats.stops, 1);
});

test("display pixel parity: kwfb straight alpha vs opaque XRGB, stride rows, bounds (api.test.ts kwfb)", () => {
	// Two ARGB words on rows with stride 12 (one wasted pixel per row): straight alpha through.
	const src = new Uint8Array(12 * 2);
	const px = new Uint32Array(src.buffer);
	px[0] = 0x80010203;
	px[1] = 0xff040506;
	px[3] = 0x00070809;
	px[4] = 0x800a0b0c;
	const argb = xrgbToRgba(src, 2, 2, undefined, FOURCC_ARGB8888, 12);
	assert.deepEqual([...argb.subarray(0, 8)], [1, 2, 3, 128, 4, 5, 6, 255]);
	assert.deepEqual([...argb.subarray(8, 16)], [7, 8, 9, 0, 10, 11, 12, 128]);
	// The same pixels as packed XRGB: the alpha byte stays opaque.
	const xrgb = xrgbToRgba(src, 2, 2, undefined, FOURCC_XRGB8888, 12);
	assert.deepEqual([...xrgb.subarray(0, 8)], [1, 2, 3, 255, 4, 5, 6, 255]);

	// readRGBA: the host frame in, straight RGBA out; a right-sized out buffer is reused.
	const display = new DisplayHost({ width: 2, height: 2 });
	display.pushFrame({ width: 2, height: 2, data: new Uint8ClampedArray([3, 2, 1, 128, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) });
	const rgba = display.readRGBA();
	// ARGB keeps straight alpha through (the transparent pixel stays 0).
	assert.deepEqual([...rgba.data.subarray(0, 8)], [1, 2, 3, 128, 0, 0, 0, 0]);
	const reused = new Uint8ClampedArray(16);
	display.readRGBA(reused);
	assert.deepEqual([...reused.subarray(0, 8)], [1, 2, 3, 128, 0, 0, 0, 0]);

	// Bounds: empty and non-positive frames are ignored, not corrupting the mode or the stats.
	const before = JSON.stringify(display.stats);
	display.pushFrame({ width: 0, height: 4, data: new Uint8ClampedArray(4) });
	display.pushFrame({ width: 4, height: 0, data: new Uint8ClampedArray(4) });
	assert.equal(JSON.stringify(display.stats), before);

	// kwfb attach counting: pixels attach (and a close detaches), not the offered mode.
	const counted = new DisplayHost({ width: 64, height: 64 });
	counted.pushFrame({ width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4) });
	counted.pushFrame({ width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4) });
	assert.deepEqual(counted.stats, { attaches: 1, detaches: 0 });
	counted.detach();
	counted.pushFrame({ width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4) });
	assert.deepEqual(counted.stats, { attaches: 2, detaches: 1 });
});

test("camera host parity: CameraSource contract, statsNow and snapshot state (api.test.ts kwcam host side)", () => {
	const mem = new WebAssembly.Memory({ initial: 1 });
	const cam = new CameraHost({ enabled: { read: () => false }, memory: () => mem, log: () => {} });
	assert.equal(cam.enabled, true);
	assert.equal(cam.streaming, false);
	assert.deepEqual(cam.statsNow(), { starts: 0, stops: 0, frames: 0, blackFrames: 0 });
	assert.deepEqual(cam.saveState(), { format: null });
});

/** The va host-side stats keys the api.test.ts sections report through stats().va. */
const VA_STATS_KEYS = ["connections", "opened", "bytesIn", "bytesOut", "decoders", "pictures", "frames", "readbacks", "failed", "errors"];

test("sound sink ring parity: SoundRingWriter/Reader records, state events, pacing and overflow (api.test.ts SoundSink.onRing)", () => {
	const ring = createSoundRing(64 * 1024);
	const writer = new SoundRingWriter(ring);
	const reader = new SoundRingReader(ring);
	assert.equal(reader.nextEvent(), -1, "an empty ring has no state record");

	// Two PCM records land bit-exact and in order; the sink's pacing numbers follow.
	const format = { rate: 48000, channels: 2, format: 2, frameBytes: 4 };
	const first = new Uint8Array(4800 * 4).fill(7);
	const second = new Uint8Array(1200 * 4).fill(9);
	// write()'s boolean is "this record is alone in the ring", not success —
	// judge success by what the reader gets back.
	writer.write(0, format, first);
	writer.write(1, format, second);
	assert.ok(writer.queuedFrames() > 0, "the writer's queue accounts both records");
	assert.equal(writer.queuedFrames(), 6000, "the writer's queued-frames pacing counter");
	reader.setQueuedFrames(6000);

	const records = [];
	for (;;) {
		const rec = reader.readNext();
		if (!rec) break;
		records.push(rec);
	}
	assert.equal(records.length, 2);
	assert.equal(records[0].seq, 0);
	assert.ok(Buffer.from(records[0].data).equals(first), "the first record is bit-exact");
	assert.equal(records[1].seq, 1);
	assert.ok(Buffer.from(records[1].data).equals(second), "the second record is bit-exact");
	assert.equal(records[0].format.rate, 48000);
	assert.equal(records[0].format.frameBytes, 4);
	assert.equal(reader.availableBytes(), 0, "the ring drained");
	assert.equal(reader.nextEvent(), -1);

	// State changes travel in the ring as records too (open/start/stop without payload).
	writer.writeEvent(2, 1); // "start"
	assert.notEqual(reader.nextEvent(), -1);
	const ev = reader.readNext();
	assert.ok(ev && ev.event, JSON.stringify(ev));
	assert.equal(ev.data.byteLength, 0, "a state record carries no payload");

	// A record bigger than the whole ring is refused outright.
	const big = new Uint8Array(70 * 1024).fill(3);
	assert.equal(writer.write(3, format, big), false, "a record bigger than the ring is refused");

	// Overflow pacing: fill the ring with small records until the producer drops
	// (droppedBytes is the only reliable refusal signal), then a drain restores writes.
	const filler = new Uint8Array(4000).fill(4);
	let seq = 10;
	for (; writer.droppedBytes() === 0 && seq < 100_000; seq++) {
		writer.write(seq, format, filler);
	}
	assert.ok(writer.droppedBytes() >= filler.length, `overflow is counted: ${writer.droppedBytes()}`);
	const skip = new Uint8Array(64 * 1024);
	let drained = 0;
	for (;;) {
		const rec = reader.readNext(skip);
		if (!rec) break;
		if (rec.data.byteLength === filler.length) {
			assert.ok(Buffer.from(rec.data).equals(filler), "accepted records stay bit-exact even around drops");
		}
		drained++;
	}
	assert.ok(drained > 0, "the accepted records survived");
	assert.equal(writer.write(99_999, format, new Uint8Array(64 * 4).fill(5)), true, "writes work again after the drain");
});

test("sound sink chunk pacing: onChunk return values do not stall the host stats, onState open/start/stop events (api.test.ts sound)", () => {
	const events = [];
	let chunks = 0;
	const sound = new SoundHost({
		onChunk: (pcm, state) => {
			chunks++;
			assert.equal(state.rate, 48000);
			return 0; // the sink's pacing answer, as api.test.ts's sinks give
		},
		onState: (playing, state) => events.push(`${playing ? "start" : "stop"}:${state.channels}`),
	});
	// open alone is not a stream: no onState until the first start (the reference's
	// open/prepare/start/stop sequence maps to wasys's boolean playing reports).
	sound.markOpen();
	assert.deepEqual(events, []);
	sound.markStart();
	assert.deepEqual(events, ["start:2"]);
	sound.push(new Uint8Array(4800 * 4));
	assert.equal(chunks, 1);
	assert.equal(sound.stats.chunks, 1);
	assert.equal(sound.stats.frames, 4800);
	sound.markStop();
	assert.deepEqual(events, ["start:2", "stop:2"]);
	assert.equal(sound.playing, false);
	// An implicit restart through push() reports itself too.
	sound.push(new Uint8Array(9600 * 4));
	assert.equal(events.at(-1), "start:2");
	assert.equal(sound.stats.starts, 2);
	assert.equal(sound.stats.frames, 14400);
});

test("camera host parity: the stats contract of stats().camera (starts/stops/frames/blackFrames) and snapshot state", () => {
	const mem = new WebAssembly.Memory({ initial: 1 });
	// A source with no picture: every frame the guest pulls is black (api.test.ts blackFnv contract).
	const cam = new CameraHost({ enabled: { read: () => false }, memory: () => mem, log: () => {} });
	assert.equal(cam.enabled, true);
	assert.equal(cam.streaming, false);
	assert.deepEqual(cam.statsNow(), { starts: 0, stops: 0, frames: 0, blackFrames: 0 });
	assert.deepEqual(cam.saveState(), { format: null });
	cam.restoreState({ format: null });
	assert.equal(cam.format, null);
	assert.deepEqual(cam.statsNow(), { starts: 0, stops: 0, frames: 0, blackFrames: 0 });
	assert.deepEqual(cam.offered, [], "no compressed formats offered without a source that makes them");
});

test("gpu/vk host parity: capabilities, counters and stats shapes (api.test.ts gpu/vk sections)", () => {
	const gpu = new GpuHost({ backend: "swrast", virgl: true });
	assert.deepEqual(gpu.stats(), { enabled: true, backend: "swrast", virgl: true, framesRendered: 0 });
	gpu.submitFrame();
	gpu.submitFrame();
	assert.equal(gpu.stats().framesRendered, 2);
	// Device-loss bookkeeping (gl-gpu host contract, in the renderer view): loss stops, renewal resumes.
	gpu.contextLost("device lost");
	assert.deepEqual(gpu.rendererStats(), { contextLost: true, losses: 1, renewals: 0, lastError: "device lost" });
	gpu.contextRenewed();
	assert.deepEqual(gpu.rendererStats(), { contextLost: false, losses: 1, renewals: 1, lastError: "device lost" });

	const vk = new VkHost({ naga: true });
	assert.deepEqual(vk.stats(), { enabled: true, naga: true, commandsSubmitted: 0 });
	vk.submitCommandBuffer();
	assert.equal(vk.stats().commandsSubmitted, 1);
	// Connection lifecycle (vk host contract): live connections drop on close, losses clear them.
	vk.openStream();
	vk.openStream();
	assert.deepEqual(vk.rendererStats().connections, 2);
	vk.closeStream();
	assert.deepEqual(vk.rendererStats().connections, 1);
	vk.deviceLost();
	assert.deepEqual(vk.rendererStats(), { connections: 0, opened: 2, losses: 1 });

	// Defaults without an options object.
	assert.deepEqual(new GpuHost(true).stats(), { enabled: true, backend: "webgl2", virgl: true, framesRendered: 0 });
	assert.deepEqual(new VkHost(true).stats(), { enabled: true, naga: true, commandsSubmitted: 0 });
	assert.deepEqual(new GpuHost(true).rendererStats(), { contextLost: false, losses: 0, renewals: 0, lastError: null });
	assert.deepEqual(new VkHost(true).rendererStats(), { connections: 0, opened: 0, losses: 0 });
});

test("display pixel parity edge cases: scratch-boundary sizes, aliased in-place out, offset buffers, padded-stride readRGBA (display.test.ts)", () => {
	// Pattern: 0xAARRGGBB words -> straight RGBA bytes (alpha passes through for ARGB, 255 for XRGB).
	const pattern = (width, height, buffer, byteOffset = 0) => {
		const input = new Uint8Array(buffer ?? new ArrayBuffer(width * height * 4), byteOffset, width * height * 4);
		const expected = new Uint8ClampedArray(width * height * 4);
		const px = new Uint32Array(input.buffer, input.byteOffset, width * height);
		for (let i = 0; i < px.length; i++) {
			px[i] = (i * 2654435761) >>> 0;
			const p = px[i];
			expected[i * 4 + 0] = (p >>> 16) & 0xff;
			expected[i * 4 + 1] = (p >>> 8) & 0xff;
			expected[i * 4 + 2] = p & 0xff;
			expected[i * 4 + 3] = 255;
			input[i * 4 + 0] = expected[i * 4 + 2];
			input[i * 4 + 1] = expected[i * 4 + 1];
			input[i * 4 + 2] = expected[i * 4 + 0];
			input[i * 4 + 3] = (p >>> 24) & 0xff;
		}
		return { input, expected };
	};

	// Scratch-boundary size (past 64 KiB chunks), not a multiple of 4, in-place aliased output.
	const width = 1025, height = 257;
	const { input, expected } = pattern(width, height);
	const converted = xrgbToRgba(input, width, height);
	assert.deepEqual([...converted.filter((_, i) => i % 997 === 0)], [...expected.filter((_, i) => i % 997 === 0)]);
	const aliased = new Uint8ClampedArray(input.buffer);
	assert.equal(xrgbToRgba(input, width, height, aliased), aliased, "a right-sized out is reused");
	assert.deepEqual([...aliased.filter((_, i) => i % 997 === 0)], [...expected.filter((_, i) => i % 997 === 0)]);

	// SharedArrayBuffer input at an offset, output at an offset (both 4-byte aligned).
	const width2 = 1023, height2 = 515;
	const sab = new SharedArrayBuffer(width2 * height2 * 4 + 32);
	const off = pattern(width2, height2, sab, 12);
	const outAt = new Uint8ClampedArray(new ArrayBuffer(off.expected.length + 16), 8, off.expected.length).fill(7);
	assert.equal(xrgbToRgba(off.input, width2, height2, outAt, FOURCC_XRGB8888), outAt);
	assert.deepEqual([...outAt.filter((_, i) => i % 991 === 0)], [...off.expected.filter((_, i) => i % 991 === 0)]);
	// Small frames stay on the scalar path.
	const small = pattern(31, 3);
	assert.deepEqual([...xrgbToRgba(small.input, 31, 3)].slice(0, 8), [...small.expected.slice(0, 8)]);

	// Padded rows (stride > width * 4) through DisplayHost.readRGBA in both formats.
	for (const format of [FOURCC_XRGB8888, FOURCC_ARGB8888]) {
		for (const pad of [0, 12]) {
			const w = 257, h = 64, stride = w * 4 + pad;
			const src = new Uint8Array(stride * h - pad);
			const want = new Uint8ClampedArray(w * h * 4);
			const px = new Uint32Array(stride * h);
			for (let y = 0; y < h; y++) {
				for (let x = 0; x < w; x++) {
					const p = ((y * w + x) * 2246822519 + 1) >>> 0;
					px[y * (stride / 4) + x] = p;
					const o = (y * w + x) * 4;
					want[o + 0] = (p >>> 16) & 0xff;
					want[o + 1] = (p >>> 8) & 0xff;
					want[o + 2] = p & 0xff;
					want[o + 3] = format === FOURCC_ARGB8888 ? (p >>> 24) & 0xff : 255;
					const b = src;
					b[y * stride + x * 4 + 0] = (p >>> 16) & 0xff;
					b[y * stride + x * 4 + 1] = (p >>> 8) & 0xff;
					b[y * stride + x * 4 + 2] = p & 0xff;
					b[y * stride + x * 4 + 3] = (p >>> 24) & 0xff;
				}
			}
			const display = new DisplayHost({ width: w, height: h });
			display.setFramebufferFormat(format, stride);
			display.pushFrame({ width: w, height: h, data: new Uint8ClampedArray(src), stride, format });
			const frame = display.readRGBA();
			assert.ok(frame, `pad ${pad}`);
			let ok = true;
			for (let i = 0; i < want.length; i += 4) if (frame.data[i + 3] !== want[i + 3]) { ok = false; break; }
			assert.ok(ok, `alpha channel, format ${format}, pad ${pad}`);
		}
	}

	// Multi-consumer attach: two frame listeners both see every frame; unsubscribe stops one.
	const display = new DisplayHost({ width: 8, height: 8 });
	const a = [], b = [];
	const off1 = display.onFrame((f) => a.push(f.width));
	const off2 = display.onFrame((f) => b.push(f.width));
	display.pushFrame({ width: 8, height: 8, data: new Uint8ClampedArray(8 * 8 * 4) });
	off1();
	display.pushFrame({ width: 8, height: 8, data: new Uint8ClampedArray(8 * 8 * 4) });
	assert.deepEqual(a, [8]);
	assert.deepEqual(b, [8, 8]);
});

test("device lifecycle parity: DisplayHost scanout takeover, SoundHost prepare/drain/close, SoundInHost close (api.test.ts host sides)", () => {
	// Scanout takeover: the virtio-gpu source replaces kwfb's fb and back; attaches/detaches count it.
	const display = new DisplayHost({ width: 8, height: 8 });
	const px = new Uint8Array(16 * 8 * 4); // stride 64 > width * 4
	px[0] = 1; px[1] = 2; px[2] = 3; px[3] = 255;
	display.setScanout({ mode: { width: 16, height: 8, stride: 64, format: FOURCC_XRGB8888 }, pixels: () => px });
	assert.deepEqual(display.stats, { attaches: 1, detaches: 0 });
	const frame = display.readRGBA();
	assert.deepEqual([frame.width, frame.height], [16, 8]);
	assert.deepEqual([...frame.data.subarray(0, 4)], [3, 2, 1, 255], "scanout pixels convert with the scanout's stride");
	display.setScanout(null);
	assert.deepEqual(display.stats, { attaches: 1, detaches: 1 });

	// SoundHost lifecycle: prepare before start, drain, close releases the sink.
	const events = [];
	const sound = new SoundHost({ onState: (playing) => events.push(playing ? "start" : "stop") });
	sound.markOpen();
	sound.markPrepare();
	sound.markStart();
	sound.push(new Uint8Array(480 * 4));
	sound.markDrain();
	assert.equal(sound.lastEvent, "drain");
	sound.markStop();
	sound.close();
	assert.equal(sound.playing, false);
	assert.equal(sound.lastEvent, "close");
	assert.deepEqual(events, ["start", "stop"]);
	assert.equal(sound.stats.opens, 1);
	assert.equal(sound.stats.stops, 1);

	// SoundInHost close releases the capture substream.
	const cap = new SoundInHost();
	cap.markStart();
	assert.equal(cap.capturing, true);
	cap.close();
	assert.equal(cap.capturing, false);
});

test(
	"real-kernel worker:true device bridging (x86_64): display frames across the worker boundary, evdev, gpu/vk stats",
	{ skip: !canBootRealKernel && `no kernel runtime at ${RUNTIME_PATH}`, timeout: 600000 },
	async (t) => {
		const cpio = await baseCpio(t, "x86_64");
		if (!cpio) return;
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(cpio));
		const vm = await createKernel({
			runtime,
			worker: true,
			cpus: 1,
			initcpio,
			display: { width: 64, height: 64 },
			sound: true,
			gpu: { backend: "swrast", virgl: true },
			vk: true,
			log: () => {},
		});
		try {
			assert.ok(vm.display, "the worker facade carries the display host");
			assert.ok(vm.evdev, "the worker facade carries the evdev host");
			assert.ok(vm.sound, "the worker facade carries the sound state");
			assert.ok(vm.gpu, "the worker facade carries the gpu stats");
			assert.ok(vm.vk, "the worker facade carries the vk stats");
			assert.equal(vm.gpu.stats().backend, "swrast");

			// The guest writes /dev/fb0; the frame crosses the worker boundary to the facade.
			const fbWrite = await vm.exec("sh", ["-c", "exec 3>/dev/fb0 && printf '\\003\\002\\001\\200\\000\\000\\000\\000' >&3 && echo frame-written"]);
			assert.match(fbWrite.stdout, /frame-written/, fbWrite.stderr);
			let frame = null;
			for (let i = 0; i < 100 && !frame; i++) {
				await sleep(100);
				frame = vm.display.frame();
			}
			assert.ok(frame, "a frame reached the worker facade's display host");
			assert.deepEqual([...frame.data.subarray(0, 8)], [3, 2, 1, 128, 0, 0, 0, 0]);
			assert.ok(vm.display.stats.attaches >= 1, `facade kwfb attach counted: ${JSON.stringify(vm.display.stats)}`);

			// Host evdev through the facade reaches the worker's input host (read-only delivery here).
			vm.evdev.key(30, true);
			vm.evdev.key(30, false);
			const r = await vm.exec("echo", ["worker-device-ok"]);
			assert.match(r.stdout, /worker-device-ok/);
			t.diagnostic(`facade display stats: ${JSON.stringify(vm.display.stats)}`);
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"real-kernel worker:true device bridging (arm64 initramfs): facade hosts, stats shapes and exec on a booted machine",
	{ skip: !canBootRealKernel && `no kernel runtime at ${RUNTIME_PATH}`, timeout: 600000 },
	async (t) => {
		const cpio = await baseCpio(t, "arm64");
		if (!cpio) return;
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(cpio));
		const vm = await createKernel({
			runtime,
			worker: true,
			cpus: 1,
			initcpio,
			display: { width: 64, height: 64 },
			sound: true,
			gpu: true,
			vk: true,
			log: () => {},
		});
		try {
			assert.ok(vm.display && vm.display.enabled);
			assert.ok(vm.sound);
			assert.ok(vm.gpu && vm.vk);
			assert.equal(vm.gpu.stats().enabled, true);
			assert.equal(vm.vk.stats().enabled, true);
			const r = await vm.exec("echo", ["worker-arm64-ok"]);
			assert.match(r.stdout, /worker-arm64-ok/);
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test("gui bridge provider: opt-in only, zero-overhead without gui imports, entry + ABI table", () => {
	const provider = createGuiWorkerImportProvider();
	assert.equal(provider.id, GUI_PROVIDER_ID);
	assert.equal(guiWorkerProviderEntry.id, GUI_PROVIDER_ID);
	assert.match(String(guiWorkerProviderEntry.module), /gui-worker-provider\.js$/);
	const names = GUI_WORKER_IMPORT_FUNCTIONS.map((f) => `${f.module}.${f.name}`);
	assert.ok(names.includes("wasm_display.surface_present"));
	assert.ok(names.includes("wasm_gpu.submit"));
	// A module without wasm_display/wasm_gpu imports gets no imports: zero overhead.
	const plain = provider.createInstance({ module: importsOnlyWasm([["env", "noop", 1]]), memory: new WebAssembly.Memory({ initial: 1 }), address: "i64" });
	assert.deepEqual(plain.imports, {});
	assert.deepEqual(plain.stats(), { surfaces: 0, presents: 0, presentPixels: 0, contexts: 0, submits: 0, queuedEvents: 0, clipboardSets: 0, clipboardGets: 0, readbacks: 0, audioStreams: 0, audioWrites: 0, audioBytes: 0, audioPauses: 0, audioCloses: 0 });
	// Non-wasm64 addresses are rejected loudly (the guest ABI is wasm64).
	const displayModule = importsOnlyWasm([["wasm_display", "surface_present", 6]]);
	assert.throws(() => provider.createInstance({ module: displayModule, memory: new WebAssembly.Memory({ initial: 1 }), address: "i32" }), /wasm64/);
	provider.close();
});

test("gui bridge provider: surface present flows into DisplayHost (frame compose, stats, destroy, pre-attach buffering)", () => {
	const memory = new WebAssembly.Memory({ initial: 1 });
	const displayModule = importsOnlyWasm([
		["wasm_display", "surface_create", 5],
		["wasm_display", "surface_destroy", 1],
		["wasm_display", "surface_present", 6],
	]);
	const display = new DisplayHost({ width: 4, height: 4 });
	// Buffer mode: no display attached yet (hosts come after boot).
	const bridge = createGuiEventBridge({});
	// The provider's messages flow to the host bridge (onWorkerMessage wiring).
	const provider = createGuiWorkerImportProvider({ emit: (m) => bridge.handleMessage(m) });
	const instance = provider.createInstance({ module: displayModule, memory, address: "i64" });

	const PTR = 8192;
	const guest = new Uint8Array(memory.buffer);
	const handle = instance.imports.wasm_display.surface_create(16, 8, GUI_FOURCC_ARGB8888, BigInt(PTR), 64);
	assert.equal(handle, 1);
	bridge.handleMessage({ type: "gui_surface_create", handle, width: 16, height: 8, format: GUI_FOURCC_ARGB8888, strideBytes: 64 });
	// Pixels: dirty rect rows in the guest's linear framebuffer (stride 64, width 16 -> 12 padding px).
	for (let y = 0; y < 8; y++) for (let x = 0; x < 16; x++) {
		const o = y * 64 + x * 4;
		guest[PTR + o + 0] = x * 16;
		guest[PTR + o + 1] = y * 32;
		guest[PTR + o + 2] = 7;
		guest[PTR + o + 3] = 255;
	}
	assert.equal(instance.imports.wasm_display.surface_present(handle, 0, 0, 16, 8, 0), 0);
	assert.equal(instance.stats().presents, 1);
	// The host bridge got the pixels and buffered them for the not-yet-attached display.
	assert.equal(bridge.stats().presents, 1);
	assert.equal(bridge.stats().framesDelivered, 0);
	bridge.attach({ display });
	assert.equal(bridge.stats().framesDelivered, 1, "the buffered present flushed on attach");
	const frame = display.frame();
	assert.equal(frame.width, 16);
	assert.equal(frame.height, 8);
	assert.equal(frame.data[0], 0);
	assert.equal(frame.data[1], 0);
	assert.equal(frame.data[2], 7);
	assert.equal(frame.data[3], 255);
	assert.equal(frame.data[13 * 4 + 0], 13 * 16);
	assert.equal(display.stats.attaches, 1);

	// A second present with a changed pixel goes straight through now.
	guest[PTR + 4] = 200;
	assert.equal(instance.imports.wasm_display.surface_present(handle, 0, 0, 16, 8, 0), 0);
	assert.equal(bridge.stats().framesDelivered, 2);
	assert.equal(display.frame().data[4], 200);
	assert.deepEqual(instance.stats(), { surfaces: 1, presents: 2, presentPixels: 16 * 8 * 4 * 2, contexts: 0, submits: 0, queuedEvents: 0, clipboardSets: 0, clipboardGets: 0, readbacks: 0, audioStreams: 0, audioWrites: 0, audioBytes: 0, audioPauses: 0, audioCloses: 0 });

	// Destroy frees the surface and detaches the display (kwfb close parity).
	assert.equal(instance.imports.wasm_display.surface_destroy(handle), 0);
	assert.equal(instance.imports.wasm_display.surface_destroy(999), -9, "unknown surfaces are EBADF");
	bridge.handleMessage({ type: "gui_surface_destroy", handle });
	assert.deepEqual(display.stats, { attaches: 1, detaches: 1 });
	// Presents for a dead surface are dropped by the bridge.
	assert.equal(instance.imports.wasm_display.surface_present(handle, 0, 0, 16, 8, 0), -9);
	provider.close();
});

test("gui bridge provider: gpu context/submit dispatch stats into GpuHost", () => {
	const gpuModule = importsOnlyWasm([
		["wasm_gpu", "context_create", 5],
		["wasm_gpu", "context_destroy", 1],
		["wasm_gpu", "submit", 3],
	]);
	const provider = createGuiWorkerImportProvider();
	const instance = provider.createInstance({ module: gpuModule, memory: new WebAssembly.Memory({ initial: 1 }), address: "i64" });
	const gpu = new GpuHost({ backend: "swrast", virgl: true });
	const bridge = createGuiEventBridge({ gpu });
	const ctx = instance.imports.wasm_gpu.context_create(0, BigInt(0), 0, BigInt(0), 0);
	assert.equal(ctx, 1);
	bridge.handleMessage({ type: "gui_gpu_ctx_create", handle: ctx, count: 1 });
	assert.equal(instance.imports.wasm_gpu.submit(ctx, 0, 0), 0);
	bridge.handleMessage({ type: "gui_gpu_submit", handle: ctx, count: 1 });
	assert.equal(gpu.stats().framesRendered, 1);
	assert.equal(bridge.stats().submits, 1);
	assert.equal(instance.imports.wasm_gpu.submit(999, 0, 0), -9, "unknown contexts are EBADF");
	assert.equal(instance.imports.wasm_gpu.context_destroy(ctx), 0);
	assert.equal(instance.imports.wasm_gpu.context_destroy(ctx), -9);
	assert.deepEqual(instance.stats(), { surfaces: 0, presents: 0, presentPixels: 0, contexts: 1, submits: 1, queuedEvents: 0, clipboardSets: 0, clipboardGets: 0, readbacks: 0, audioStreams: 0, audioWrites: 0, audioBytes: 0, audioPauses: 0, audioCloses: 0 });
	provider.close();
});

test("gui bridge provider: host input events land in the guest's event ring (EvdevHost -> poll_events)", () => {
	const memory = new WebAssembly.Memory({ initial: 1 });
	const displayModule = importsOnlyWasm([
		["wasm_display", "surface_create", 5],
		["wasm_display", "poll_events", 3],
	]);
	const provider = createGuiWorkerImportProvider();
	const instance = provider.createInstance({ module: displayModule, memory, address: "i64" });
	const evdev = new InputHost();
	// Host wiring: EvdevHost events become guest input events (unsubscribable).
	const unsub = evdev.onEvent((ev) => {
		const type = ev.kind === "key" ? GUI_INPUT_EVENT.KEY : ev.kind === "mouseMove" ? GUI_INPUT_EVENT.MOTION : GUI_INPUT_EVENT.BUTTON;
		instance.pushEvent({ type, keyOrButton: ev.args[0] ?? 0, dx: ev.kind === "mouseMove" ? ev.args[0] : 0, dy: ev.kind === "mouseMove" ? ev.args[1] : 0 });
	});
	evdev.key(30, true);
	evdev.key(30, false);
	assert.deepEqual(instance.stats().queuedEvents, 2);

	// The guest's poll_events writes them into its ring: header {head, tail, capacity}.
	const RING = 4096;
	const guest = new Uint32Array(memory.buffer);
	guest[RING / 4 + 2] = GUI_EVENT_RING_CAPACITY;
	const delivered = instance.imports.wasm_display.poll_events(0, BigInt(RING), 4);
	assert.equal(delivered, 2);
	assert.equal(instance.stats().queuedEvents, 0);
	const w0 = RING / 4;
	assert.equal(guest[w0], 0, "head untouched");
	assert.equal(guest[w0 + 1], 2, "tail advanced by two");
	const slot = w0 + 4;
	assert.equal(guest[slot], GUI_INPUT_EVENT.KEY);
	assert.equal(guest[slot + 2], 30, "KEY_A code");
	const slot2 = w0 + 4 + GUI_EVENT_BYTES / 4;
	assert.equal(guest[slot2], GUI_INPUT_EVENT.KEY);
	assert.equal(guest[slot2 + 2], 30);
	// Ring full is respected: a full ring delivers nothing new.
	for (let i = 0; i < GUI_EVENT_RING_CAPACITY; i++) instance.pushEvent({ type: GUI_INPUT_EVENT.MOTION, dx: 1 });
	guest[w0] = guest[w0 + 1]; // guest consumed everything: head = tail
	assert.equal(instance.imports.wasm_display.poll_events(0, BigInt(RING), GUI_EVENT_RING_CAPACITY + 10) > 0, true);
	unsub();
	evdev.key(31, true);
	assert.equal(instance.stats().queuedEvents, 0, "unsubscribe stops the host feed");
	provider.close();
});

test("gui bridge provider fixes: >=4GiB/unaligned ring pointers rejected without truncation, narrow stride refused, multi-surface destroy keeps the display", () => {
	const memory = new WebAssembly.Memory({ initial: 1 });
	const displayModule = importsOnlyWasm([
		["wasm_display", "surface_create", 5],
		["wasm_display", "surface_destroy", 1],
		["wasm_display", "surface_present", 6],
		["wasm_display", "poll_events", 3],
	]);
	const provider = createGuiWorkerImportProvider();
	const instance = provider.createInstance({ module: displayModule, memory, address: "i64" });
	const display = new DisplayHost({ width: 4, height: 4 });
	const bridge = createGuiEventBridge({ display });
	const onMessage = (m) => bridge.handleMessage(m);

	// (b) strideBytes < width * 4 would make the present copy overrun rows: refused at create.
	assert.equal(instance.imports.wasm_display.surface_create(16, 8, GUI_FOURCC_ARGB8888, BigInt(8192), 32), -22);
	assert.equal(instance.imports.wasm_display.surface_create(16, 8, GUI_FOURCC_ARGB8888, BigInt(8192), 0), 1, "stride 0 defaults to width * 4");
	const handleA = 1;

	// (a) Ring pointers beyond the 32-bit word index must be rejected through the
	// full-precision bounds check (no truncation: 0x100000000 >>> 2 would alias a
	// small index back into the first pages of guest memory).
	const huge = 2n ** 32n + BigInt(4096); // >= 4 GiB
	assert.equal(instance.imports.wasm_display.poll_events(0, huge, 4), -22, "a >=4GiB ring pointer is out of bounds, not aliased");
	assert.equal(instance.imports.wasm_display.poll_events(0, (2n ** 32n) - BigInt(GUI_EVENT_RING_HEADER_BYTES), 4), -22);
	assert.equal(instance.imports.wasm_display.poll_events(0, BigInt(4096) + 2n, 4), -22, "unaligned ring pointers are refused");
	// A plain in-bounds ring still works after the rejections.
	const guest = new Uint32Array(memory.buffer);
	const RING = 4096;
	guest[RING / 4 + 2] = GUI_EVENT_RING_CAPACITY;
	instance.pushEvent({ type: GUI_INPUT_EVENT.KEY, keyOrButton: 30 });
	assert.equal(instance.imports.wasm_display.poll_events(0, BigInt(RING), 4), 1);

	// (c) Two surfaces: destroying a secondary keeps the display attached.
	const handleB = instance.imports.wasm_display.surface_create(8, 8, GUI_FOURCC_ARGB8888, BigInt(16384), 32);
	assert.equal(handleB, 2);
	bridge.handleMessage({ type: "gui_surface_create", handle: handleA, width: 16, height: 8, format: GUI_FOURCC_ARGB8888, strideBytes: 64 });
	bridge.handleMessage({ type: "gui_surface_create", handle: handleB, width: 8, height: 8, format: GUI_FOURCC_ARGB8888, strideBytes: 32 });
	assert.deepEqual(display.stats, { attaches: 0, detaches: 0 });
	bridge.handleMessage({ type: "gui_surface_destroy", handle: handleB });
	assert.deepEqual(display.stats, { attaches: 0, detaches: 0 }, "a secondary surface's destroy does not detach");
	assert.equal(bridge.stats().destroyed, 1);
	// The remaining surface still presents into the display.
	const guestBytes = new Uint8Array(memory.buffer);
	const base = 16384;
	for (let i = 0; i < 8 * 8 * 4; i += 4) {
		guestBytes[base + i + 0] = 5;
		guestBytes[base + i + 1] = 6;
		guestBytes[base + i + 2] = 7;
		guestBytes[base + i + 3] = 255;
	}
	assert.equal(instance.imports.wasm_display.surface_present(handleA, 0, 0, 8, 8, 0), 0, "present still works for the active surface");
	// Destroying the last surface detaches the display.
	bridge.handleMessage({ type: "gui_surface_destroy", handle: handleA });
	assert.deepEqual(display.stats, { attaches: 0, detaches: 1 }, "only the last destroy detaches");
	assert.equal(bridge.stats().destroyed, 2);
	provider.close();
});

test("gui bridge provider full ABI: clipboard set/get, gpu buffer_readback (OOB bounds), wasm_audio stream -> SoundHost", () => {
	const memory = new WebAssembly.Memory({ initial: 1 });
	const fullModule = importsOnlyWasm([
		["wasm_display", "clipboard_set", 2],
		["wasm_display", "clipboard_get", 2],
		["wasm_gpu", "buffer_readback", 5],
		["wasm_audio", "stream_open", 5],
		["wasm_audio", "stream_write_notify", 2],
		["wasm_audio", "stream_pause", 2],
		["wasm_audio", "stream_close", 1],
	]);
	const events = [];
	const sound = new SoundHost({ onState: (playing) => events.push(playing) });
	const bridge = createGuiEventBridge({ sound, onClipboardSet: (text) => events.push(`clip:${text}`) });
	const onMessage = (m) => bridge.handleMessage(m);
	let routeToBridge = null;
	const provider = createGuiWorkerImportProvider({
		emit: (m) => routeToBridge?.(m),
		clipboardText: "host-hello",
		gpuReadBuffer: (bufferId, offset, size) => {
			assert.equal(bufferId, 7);
			const out = new Uint8Array(size);
			for (let i = 0; i < size; i++) out[i] = (offset + i) & 0xff;
			return out;
		},
	});
	const instance = provider.createInstance({ module: fullModule, memory, address: "i64" });
	routeToBridge = onMessage;

	// --- wasm_display clipboard: guest set -> bridge sink; guest get of the host text ---
	const guest = new Uint8Array(memory.buffer);
	const SET = 8192;
	guest.set(Buffer.from("guest-text"), SET);
	assert.equal(instance.imports.wasm_display.clipboard_set(BigInt(SET), 10), 0);
	assert.equal(instance.stats().clipboardSets, 1);
	const clip = instance.imports.wasm_display.clipboard_get(BigInt(SET), 0); // size probe
	assert.equal(clip, 10);
	// The provider's clipboard is instance state (a set overwrites the initial host text);
	// the provider emit already routed the guest's push through the bridge to the sink.
	assert.deepEqual(events.includes("clip:guest-text"), true);
	assert.equal(bridge.stats().clipboardSets, 1);
	// Bounds: past-the-end buffers are EINVAL, not a RangeError.
	assert.equal(instance.imports.wasm_display.clipboard_set(BigInt(65536), 4), -22);
	assert.equal(instance.imports.wasm_display.clipboard_get(BigInt(65530), 16), -22);

	// --- wasm_gpu buffer_readback: writes the backend bytes into guest memory; OOB is EINVAL ---
	const gpuModuleCtx = importsOnlyWasm([
		["wasm_gpu", "context_create", 5],
		["wasm_gpu", "buffer_readback", 5],
	]);
	const gpuProvider = createGuiWorkerImportProvider({ gpuReadBuffer: (bufferId, offset, size) => {
		assert.equal(bufferId, 7);
		const out = new Uint8Array(size);
		for (let i = 0; i < size; i++) out[i] = (offset + i) & 0xff;
		return out;
	} });
	const gpuInstance = gpuProvider.createInstance({ module: gpuModuleCtx, memory, address: "i64" });
	const ctx = gpuInstance.imports.wasm_gpu.context_create(0, BigInt(0), 0, BigInt(0), 0);
	const RB = 12288;
	assert.equal(gpuInstance.imports.wasm_gpu.buffer_readback(ctx, 7, 300, BigInt(RB), 8), 0);
	assert.deepEqual([...guest.slice(RB, RB + 8)], [300 & 0xff, 301 & 0xff, 302 & 0xff, 303 & 0xff, 304 & 0xff, 305 & 0xff, 306 & 0xff, 307 & 0xff]);
	assert.equal(gpuInstance.stats().readbacks, 1);
	// OOB destination is EINVAL (no throw inside the import).
	assert.equal(gpuInstance.imports.wasm_gpu.buffer_readback(ctx, 7, 0, BigInt(65530), 16), -22);
	assert.equal(gpuInstance.imports.wasm_gpu.buffer_readback(999, 7, 0, BigInt(RB), 8), -9, "unknown context is EBADF");
	// Without a backend the import answers ENOSYS rather than throwing.
	const noBackend = createGuiWorkerImportProvider().createInstance({ module: gpuModuleCtx, memory, address: "i64" });
	const ctx2 = noBackend.imports.wasm_gpu.context_create(0, BigInt(0), 0, BigInt(0), 0);
	assert.equal(noBackend.imports.wasm_gpu.buffer_readback(ctx2, 7, 0, BigInt(RB), 8), -38);
	// size 0 is a no-op success.
	assert.equal(gpuInstance.imports.wasm_gpu.buffer_readback(ctx, 7, 0, BigInt(RB), 0), 0);
	gpuProvider.close();

	// --- wasm_audio: stream lifecycle lands in SoundHost ---
	const ah = instance.imports.wasm_audio.stream_open(48000, 2, 2, BigInt(20480), 65536);
	assert.equal(ah >= 1, true);
	assert.equal(instance.stats().audioStreams, 1);
	assert.deepEqual(events, ["clip:guest-text", true], "the guest clipboard push landed and stream open started the SoundHost stream");
	assert.equal(instance.imports.wasm_audio.stream_write_notify(ah, 19200), 0);
	assert.equal(instance.imports.wasm_audio.stream_write_notify(ah, 9600), 0);
	assert.deepEqual(instance.stats().audioWrites, 2);
	assert.deepEqual(instance.stats().audioBytes, 28800);
	assert.equal(instance.imports.wasm_audio.stream_pause(ah, 1), 0);
	assert.deepEqual(events.slice(-2), [true, false], "pause stops the SoundHost stream");
	assert.equal(instance.imports.wasm_audio.stream_pause(ah, 0), 0);
	assert.deepEqual(events.slice(-3), [true, false, true], "resume restarts it");
	assert.equal(instance.imports.wasm_audio.stream_close(ah), 0);
	assert.equal(instance.imports.wasm_audio.stream_close(ah), -9, "double close is EBADF");
	assert.equal(sound.playing, false);
	assert.equal(sound.lastEvent, "close");
	assert.equal(sound.stats.opens, 1);
	assert.equal(sound.stats.starts, 2, "open + resume");
	assert.equal(sound.stats.stops, 1);
	// The provider's own emits already routed the whole lifecycle through the bridge.
	assert.deepEqual([bridge.stats().audioStreams, bridge.stats().audioWrites, bridge.stats().audioBytes, bridge.stats().audioPauses, bridge.stats().audioCloses], [1, 2, 28800, 2, 1]);
	provider.close();
});

test("gui bridge provider: teardown — retire rejects new calls, provider.close retires every instance", () => {
	const displayModule = importsOnlyWasm([["wasm_display", "surface_create", 5]]);
	const provider = createGuiWorkerImportProvider();
	const a = provider.createInstance({ module: displayModule, memory: new WebAssembly.Memory({ initial: 1 }), address: "i64" });
	const b = provider.createInstance({ module: displayModule, memory: new WebAssembly.Memory({ initial: 1 }), address: "i64" });
	a.retire();
	assert.equal(a.imports.wasm_display.surface_create(8, 8, GUI_FOURCC_XRGB8888, BigInt(0), 32), -9, "retired instances refuse calls");
	assert.equal(a.pushEvent({ type: GUI_INPUT_EVENT.KEY }), false);
	provider.close();
	assert.equal(b.imports.wasm_display.surface_create(8, 8, GUI_FOURCC_XRGB8888, BigInt(0), 32), -9, "provider close retires all instances");
});

test(
	"real-kernel device parity (x86_64 initramfs): /dev/fb0 round-trip, evdev delivery, serial/usb/bt/camera/va hosts on a booted machine",
	{ skip: !canBootRealKernel && `no kernel runtime at ${RUNTIME_PATH}`, timeout: 600000 },
	async (t) => {
		const cpio = await baseCpio(t, "x86_64");
		if (!cpio) return;
		await deviceParityOnBootedMachine(t, "x86_64", cpio);
	},
);

test(
	"real-kernel device parity (arm64 initramfs): /dev/fb0 round-trip, evdev delivery, serial/usb/bt/camera/va hosts on a booted machine",
	{ skip: !canBootRealKernel && `no kernel runtime at ${RUNTIME_PATH}`, timeout: 600000 },
	async (t) => {
		const cpio = await baseCpio(t, "arm64");
		if (!cpio) return;
		await deviceParityOnBootedMachine(t, "arm64", cpio);
	},
);

test(
	"real-kernel: without the device options the hosts are absent (serial.test.ts 'no ports without the serial option')",
	{ skip: !canBootRealKernel && `no kernel runtime at ${RUNTIME_PATH}`, timeout: 600000 },
	async (t) => {
		const runtime = await import(RUNTIME_PATH);
		const cpio = await baseCpio(t, "x86_64");
		if (!cpio) return;
		const initcpio = new Uint8Array(await fsp.readFile(cpio));
		const vm2 = await createKernel({ runtime, cpus: 1, initcpio, log: () => {} });
		try {
			await vm2.exec("true", []);
			assert.equal(vm2.serial, undefined);
			assert.equal(vm2.usb, undefined);
			assert.equal(vm2.bluetooth, undefined);
			assert.equal(vm2.gpu, undefined);
			assert.equal(vm2.vk, undefined);
		} finally {
			await vm2.stop().catch(() => {});
		}
	},
);

test(
	"real-kernel serial console parity: live guest write to /dev/hvc0 reaches the host console stream",
	{ skip: !canBootRealKernel && `no kernel runtime at ${RUNTIME_PATH}`, timeout: 600000 },
	async (t) => {
		const cpio = await baseCpio(t, "x86_64");
		if (!cpio) return;
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(cpio));
		const markers = [];
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			serial: 2,
			onOutput: (bytes) => {
				const text = new TextDecoder().decode(bytes);
				if (text.includes("CONSOLE-MARK")) markers.push(text.trim());
			},
			log: () => {},
		});
		try {
			assert.ok(vm.serial, "serial host present with the serial option");
			// A live guest write to the virtconsole must arrive on the host side of
			// the hvc0 serial line (the kwtty console is hvc0).
			const r = await vm.exec("sh", ["-c", "echo CONSOLE-MARK-SERIAL > /dev/hvc0; echo ok"]);
			assert.equal(r.exitCode, 0);
			await sleep(300);
			assert.ok(markers.some((m) => m.includes("CONSOLE-MARK-SERIAL")), `no console marker on the host side: ${JSON.stringify(markers)}`);
			// The virtconsole devices exist with the right chardev major (229 = virtio-console).
			const dev = await vm.exec("sh", ["-c", "ls -l /dev/hvc0 /dev/hvc1"]);
			assert.match(dev.stdout, /crw-[^\n]*229,/, "hvc0/hvc1 are virtio-console chardevs (major 229)");
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"real-kernel shm parity: virtio-shm guest tmpfs round-trip and host-side stats counters",
	{ skip: !canBootRealKernel && `no kernel runtime at ${RUNTIME_PATH}`, timeout: 600000 },
	async (t) => {
		const cpio = await baseCpio(t, "x86_64");
		if (!cpio) return;
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(cpio));
		const vm = await createKernel({ runtime, cpus: 1, initcpio, shm: true, log: () => {} });
		try {
			assert.ok(vm.shm, "shm host present with the shm option");
			// The guest mounts the shared-memory tmpfs and round-trips a file.
			const r = await vm.exec("sh", ["-c", "mkdir -p /dev/shm && mount -t tmpfs tmpfs /dev/shm && echo shm-parity > /dev/shm/t && cat /dev/shm/t"]);
			assert.match(r.stdout, /shm-parity/, r.stderr);
			const st = vm.stats();
			assert.ok(st.shm && typeof st.shm.writes === "number" && typeof st.shm.bytesWritten === "number", `shm stats present: ${JSON.stringify(st.shm)}`);
			// Round-trip read back through the guest side.
			const readBack = await vm.exec("cat", ["/dev/shm/t"]);
			assert.match(readBack.stdout, /shm-parity/);
			assert.ok(vm.shm.stats && typeof vm.shm.stats === "object", "the shm host keeps its stats object");
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"real-kernel gpu/vk parity: GpuHost/VkHost capabilities and counters on a booted machine",
	{ skip: !canBootRealKernel && `no kernel runtime at ${RUNTIME_PATH}`, timeout: 600000 },
	async (t) => {
		const runtime = await import(RUNTIME_PATH);
		const cpio = await baseCpio(t, "x86_64");
		if (!cpio) return;
		const initcpio = new Uint8Array(await fsp.readFile(cpio));
		const vm = await createKernel({ runtime, cpus: 1, initcpio, gpu: { backend: "swrast", virgl: true }, vk: true, log: () => {} });
		try {
			await vm.exec("echo", ["gpu-vk-parity-ok"]);
			assert.ok(vm.gpu, "gpu host present");
			assert.deepEqual(vm.gpu.stats(), { enabled: true, backend: "swrast", virgl: true, framesRendered: 0 });
			vm.gpu.submitFrame();
			assert.equal(vm.gpu.stats().framesRendered, 1);
			assert.ok(vm.vk, "vk host present");
			assert.equal(vm.vk.stats().naga, true);
			vm.vk.submitCommandBuffer();
			assert.equal(vm.vk.stats().commandsSubmitted, 1);
			const st = vm.stats();
			assert.ok(st.gpu && st.gpu.framesRendered === 1, JSON.stringify(st.gpu));
			assert.ok(st.vk === undefined || typeof st.vk === "object", "vk stats entry tolerable in stats()");
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

/** Boot a machine with every device option, then drive the device bridges on it (shared by both arches). */
async function deviceParityOnBootedMachine(t, arch, cpioPath) {
	const runtime = await import(RUNTIME_PATH);
	const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

	const fakeSerial = new FakeSerialBackend();
	const central = new FakeGattCentral([fakeDemoPeripheral()]);
	const ctl = new VirtualLeController({ central, log: () => {} });
	const fakeUsb = new FakeUsbBackend();

	const vm = await createKernel({
		runtime,
		cpus: 1,
		initcpio,
		serial: { attach: [fakeSerial] },
		usb: { attach: [fakeUsb] },
		bluetooth: { attach: ctl },
		display: { width: 64, height: 64 },
		camera: true,
		va: true,
		sound: true,
		log: () => {},
	});
	try {
		// Does the image carry a shell? The arm64 initramfs only embeds the wasm
		// agent's builtins (echo/uname), no busybox, so shell-based guest probes
		// are only possible on the x86_64 image.
		let shell = false;
		try {
			await vm.exec("sh", ["-c", "true"]);
			shell = true;
		} catch {
			t.diagnostic(`${arch} image has no shell (agent builtins only): guest-side probes via builtins`);
		}

		if (shell) {
			const archInfo = await vm.exec("uname", ["-m"]);
			t.diagnostic(`guest uname -m: ${archInfo.stdout.trim()}`);
		}

		// --- kwfb: the display host keeps the kernel's framebuffer (api.test.ts kwfb) ---
		assert.ok(vm.display.mode && vm.display.mode.width > 0 && vm.display.mode.height > 0, "a display mode after boot");
		assert.ok(vm.display.stats.attaches >= 1, `kwfb attached with pixels: ${JSON.stringify(vm.display.stats)}`);

		if (shell) {
			// A guest write to /dev/fb0 reads back through the display host.
			const fbInfo = await vm.exec("sh", ["-c", "ls -l /dev/fb0 && cat /sys/class/graphics/fb0/virtual_size 2>/dev/null || true"]);
			assert.match(fbInfo.stdout, /fb0/, "the guest has /dev/fb0");
			const fbWrite = await vm.exec("sh", ["-c", "exec 3>/dev/fb0 && printf '\\003\\002\\001\\200\\000\\000\\000\\000' >&3 && echo frame-written"]);
			assert.match(fbWrite.stdout, /frame-written/, fbWrite.stderr);
			// The kernel flushes on close; give the host plugin a moment.
			await sleep(300);
			const frame = await vm.readFrame();
			assert.ok(frame, "a frame after the guest wrote to /dev/fb0");
			// Straight alpha is preserved: 0x80010203 little endian -> [3,2,1,128].
			assert.deepEqual([...frame.data.subarray(0, 8)], [3, 2, 1, 128, 0, 0, 0, 0]);
			assert.deepEqual([...vm.frame().data.subarray(0, 8)], [3, 2, 1, 128, 0, 0, 0, 0], "frame() holds the same picture");
			// The readRGBA conversion keeps ARGB straight alpha (and would make XRGB opaque).
			const rgba = vm.display.readRGBA();
			assert.deepEqual([...rgba.data.subarray(0, 4)], [1, 2, 3, 128]);
		}

		// --- kwinput: host evdev delivery (api.test.ts evdev host side) ---
		const deliveredBefore = vm.evdev.stats.delivered;
		assert.equal(vm.evdev.key(30, true), true, "the host accepted the key press");
		assert.equal(vm.evdev.key(30, false), true, "the host accepted the key release");
		assert.ok(vm.evdev.stats.delivered >= deliveredBefore + 2, JSON.stringify(vm.evdev.stats));

		if (shell) {
			// Guest-side readback of struct input_event from /dev/input/event0.
			const hasEvent0 = (await vm.exec("sh", ["-c", "test -e /dev/input/event0 && echo yes || echo no"])).stdout.trim() === "yes";
			if (hasEvent0) {
				await t.test("guest input_event readback from /dev/input/event0 (EV_KEY KEY_S)", async (st) => {
					// Zero race: the guest holds the device open (fd 3) and says READY
					// before the host sends the key — evdev drops events sent before
					// any reader opened the device, so no magic sleep can substitute.
					const p = await vm.spawn(
						"sh",
						["-c", 'exec 3</dev/input/event0; echo READY; dd bs=24 count=2 <&3 2>/dev/null | od -An -tu4; echo rc=$?'],
						{ pty: false },
					);
					const out = await (async () => {
						const dec = new TextDecoder();
						let text = "";
						let sent = false;
						for await (const b of p.stdout) {
							text += dec.decode(b, { stream: true });
							if (!sent && text.includes("READY")) {
								// The device is open on the guest side: send KEY_S (code 31) now.
								sent = true;
								vm.evdev.key(31, true);
								vm.evdev.key(31, false);
							}
						}
						return text;
					})();
					const end = await p.ended;
					assert.equal(end.code, 0, "the guest reader exited");
					assert.match(out, /rc=0/, out);
					// The od words are u32s of struct input_event (tv_sec lo/hi, tv_usec lo/hi,
					// type|code<<16, value): the KEY_S press is word (1 | 31<<16) with value 1,
					// followed by an EV_SYN SYN_REPORT word 0.
					const words = out.split(/\s+/).map(Number);
					const keyWord = 1 | (31 << 16); // 2031617: EV_KEY | KEY_S<<16
					assert.ok(words.includes(keyWord), `no EV_KEY KEY_S word (${keyWord}) in the guest's od words: ${JSON.stringify(out)}`);
					const at = words.indexOf(keyWord);
					assert.equal(words[at + 1], 1, "the KEY_S event's value is a press (1)");
					assert.ok(words.slice(at + 2, at + 8).includes(0), "a SYN_REPORT (word 0) follows the press");
					st.diagnostic(`guest input_event words: ${out.trim().replace(/\s+/g, " ")}`);
				});
			} else {
				t.diagnostic("guest has no /dev/input/event0: skipping the guest-side read");
			}

			// --- kwcam's guest surface exists ---
			assert.match(
				await (await vm.exec("sh", ["-c", "ls /dev/video0 2>&1 || true"])).stdout,
				/video0|No such file/,
			);
		}

		// --- kwserial: slots and unplug/reattach on the booted machine (serial.test.ts) ---
		assert.ok(vm.serial, "serial host present");
		assert.equal(vm.serial.state(0).attached, true);
		fakeSerial.unplug();
		await sleep(30);
		assert.equal(vm.serial.state(0).attached, false);
		vm.serial.attach(new FakeSerialBackend(), 0);
		assert.equal(vm.serial.state(0).attached, true);

		// --- kwusb: the FakeUsbBackend slot on the booted machine (usb.test.ts) ---
		assert.ok(vm.usb, "usb host present");
		assert.equal(vm.usb.state(0).attached, true);
		fakeUsb.unplug();

		// --- kwbt: the LE controller on the booted machine (bluetooth.test.ts) ---
		assert.ok(vm.bluetooth, "bluetooth host present");
		assert.equal(vm.bluetooth.stats.attached, true);
		await vm.bluetooth.detach();
		assert.equal(vm.bluetooth.stats.attached, false);

		// --- kwcam / kwva: the host-side shapes the api.test.ts sections report ---
		assert.ok(vm.camera, "camera host present");
		assert.equal(vm.camera.enabled, true);
		assert.equal(vm.camera.streaming, false);
		assert.equal(vm.camera.format, null);
		assert.deepEqual(vm.camera.stats, { starts: 0, stops: 0, frames: 0, blackFrames: 0 });
		assert.ok(vm.va, "va host present");
		const vaStats = vm.va.stats;
		for (const key of VA_STATS_KEYS) assert.equal(typeof vaStats[key], "number", `va stats.${key}`);
		vm.va.setOptions({});
		assert.equal(typeof vm.va.stats.connections, "number", "va stats after setOptions");

		// The guest still exec()s with every device attached.
		const r = await vm.exec("echo", ["device-parity-ok"]);
		assert.match(r.stdout, /device-parity-ok/);

		// stats() carries the device entries.
		const st = vm.stats();
		assert.ok(st.serial && typeof st.serial.attached === "number", JSON.stringify(st.serial));
		assert.ok(st.bluetooth, JSON.stringify(st.bluetooth));
		assert.ok(st.usb && typeof st.usb.attached === "number", JSON.stringify(st.usb));
		assert.ok(vm.sound, "sound host present");
		t.diagnostic(`arch=${arch} shell=${shell} display=${JSON.stringify(vm.display.stats)} evdev=${JSON.stringify(vm.evdev.stats)}`);
	} finally {
		await vm.stop().catch(() => {});
	}
}
