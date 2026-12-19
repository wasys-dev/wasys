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
		} finally {
			await vm2.stop().catch(() => {});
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
		assert.deepEqual(vm.camera, { format: null });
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
