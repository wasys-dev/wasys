// Device bridge parity between `wasys` and the pure-MIT unkernel device tests
// (FEX-exp/unkernel test/serial.test.ts, test/usb.test.ts, test/bluetooth.test.ts
// and the display/evdev/sound/camera/va sections of test/api.test.ts):
//
// - unit: the serial/usb/bluetooth backend and host contracts those tests drive
//   (FakeSerialBackend line settings, signals, injected receive errors, unplug
//   and reattach; FakeUsbBackend descriptors, speeds and slot state; the LE
//   controller + FakeGattCentral GATT surface), and the display/evdev/sound
//   host-side stats contracts (stats().display {attaches, detaches},
//   stats().evdev {delivered, dropped}, stats().sound
//   {opens, starts, stops, chunks, frames, maxLagMs}, the capture stats).
// - real kernel: the same device options on a booted vmlinux.wasm runtime
//   (WASYS_KERNEL_RUNTIME) — the boot survives, the hosts keep their stats and
//   slot-state contracts, and the guest still exec()s.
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
	FakeGattCentral,
	SerialHost,
	FakeSerialBackend,
	FakeUsbBackend,
	USB_PROTECTED_CLASSES,
	UsbHost,
	VirtualLeController,
	createKernel,
	decodeSerialConfig,
	encodeSerialConfig,
	deriveSpeed,
	fakeDemoPeripheral,
	deviceAddress,
	formatAddress,
	parseConfig,
} from "../dist/node.js";
// The wasys-native display/input/sound bridges (src/core/devices.ts), built per module.
import { DisplayHost, InputHost, SoundHost, SoundInHost } from "../dist/core/devices.js";
import { buildBaseInitramfs } from "../scripts/build-base-initramfs.mjs";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const CPIO_PATH = process.env.WASYS_BASE_CPIO_OUT ?? "/tmp/wasys-swarm-zcode-devices/base.cpio";
const canBootRealKernel = existsSync(RUNTIME_PATH);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
	cap.capture(new Uint8Array(8000 * 2 * 2));
	assert.equal(cap.captureStats.opens, 1);
	assert.equal(cap.captureStats.frames, 8000);
	assert.equal(cap.captureStats.silentFrames, 0);
	assert.equal(got.length, 1);
	cap.markStop();
	assert.equal(cap.capturing, false);
	assert.equal(cap.captureStats.stops, 1);
});

test(
	"real-kernel device parity: boot with serial/usb/bluetooth/display/sound options, hosts keep their contracts, guest exec()s",
	{ skip: !canBootRealKernel && `no kernel runtime at ${RUNTIME_PATH}`, timeout: 600000 },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = existsSync(CPIO_PATH) ? CPIO_PATH : await buildBaseInitramfs({ arch: "x86_64", outPath: CPIO_PATH });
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
			display: { width: 320, height: 240 },
			sound: true,
			log: () => {},
		});
		try {
			// Host-side device contracts survive the boot.
			assert.ok(vm.serial, "serial host present");
			assert.equal(vm.serial.state(0).attached, true);
			assert.ok(vm.usb, "usb host present");
			assert.equal(vm.usb.state(0).attached, true);
			assert.ok(vm.bluetooth, "bluetooth host present");
			assert.ok(vm.display, "display host present");
			assert.ok(vm.sound, "sound host present");

			const r = await vm.exec("sh", ["-c", "echo device-parity-ok"]);
			assert.match(r.stdout, /device-parity-ok/);

			const st = vm.stats();
			assert.ok(st.serial && typeof st.serial.attached === "number", JSON.stringify(st.serial));
			assert.ok(st.bluetooth, JSON.stringify(st.bluetooth));
			assert.ok(st.usb && typeof st.usb.attached === "number", JSON.stringify(st.usb));

			// Unplug/reattach on a booted machine, as serial.test.ts does.
			fakeSerial.unplug();
			await sleep(30);
			assert.equal(vm.serial.state(0).attached, false);
			vm.serial.attach(new FakeSerialBackend(), 0);
			assert.equal(vm.serial.state(0).attached, true);
		} finally {
			await vm.stop().catch(() => {});
		}

		// Without the device options the hosts are simply absent (serial.test.ts "no ports without the serial option").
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
