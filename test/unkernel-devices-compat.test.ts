import test from "node:test";
import assert from "node:assert/strict";

import {
	Deframer,
	FakeGattCentral,
	FakeSerialBackend,
	FakeUsbBackend,
	H4Framer,
	SHM_PAGE_SIZE,
	ShmDevice,
	ShmInPlace,
	VirtualLeController,
	advertisingData,
	decodeSerialConfig,
	deriveSpeed,
	encodeSerialConfig,
	fakeDemoPeripheral,
	formatProfile,
	frame,
	inlineShm,
	parseConfig,
	randomControllerAddress,
} from "../src/node.ts";
import {
	serialPortLabel,
	usbDeviceLabel,
	webBluetoothBlocker,
	webSerialBlocker,
	webUsbBlocker,
} from "../src/web.ts";

test("Unkernel MIT Serial & USB backends and config codecs", async () => {
	const cfg = { baudRate: 115200, dataBits: 8, parity: "none", stopBits: 1, flowControl: "none" } as const;
	const decoded = decodeSerialConfig(cfg.baudRate, encodeSerialConfig(cfg));
	assert.equal(decoded.baudRate, 115200);
	assert.equal(decoded.dataBits, 8);

	const serial = new FakeSerialBackend({ info: { name: "test-tty" } });
	await serial.open(cfg);
	await serial.write(new TextEncoder().encode("AT\r\n"));
	assert.equal(serial.calls.length >= 1, true);
	await serial.close();

	const usb = new FakeUsbBackend();
	assert.equal(Array.isArray(usb.calls), true);
	const desc = new Uint8Array([9, 2, 9, 0, 0, 1, 0, 0x80, 50]);
	const devDesc = new Uint8Array(18);
	devDesc[0] = 18; devDesc[1] = 1; devDesc[2] = 0x00; devDesc[3] = 0x02; devDesc[7] = 64;
	assert.equal(deriveSpeed(devDesc, [desc]), "high");
	const parsed = parseConfig(desc);
	assert.equal(parsed.value, 1);
	assert.equal(parsed.interfaces.length, 0);
});

test("Unkernel MIT Bluetooth H4, VirtualLeController, SHM & gl-stream Deframer", async () => {
	const { adv } = advertisingData({ id: "dev1", name: "wasys-ble", uuids: ["0000180f-0000-1000-8000-00805f9b34fb"] });
	assert.ok(adv.length > 0);
	const randAddr = randomControllerAddress("test");
	assert.equal(randAddr.length, 6);

	const central = new FakeGattCentral([fakeDemoPeripheral()]);
	const ctrl = new VirtualLeController(central);
	assert.ok(ctrl);
	const framer = new H4Framer();
	assert.ok(framer);

	const shm = new ShmInPlace(new SharedArrayBuffer(SHM_PAGE_SIZE), new SharedArrayBuffer(32768));
	assert.ok(shm);
	const mem = new WebAssembly.Memory({ initial: 1 });
	const inline = inlineShm(new ShmDevice({ enabled: true, memory: () => mem }));
	assert.ok(inline);

	const deframer = new Deframer();
	const pkt = frame(1, 0, new Uint8Array([1, 2, 3, 4, 5]));
	deframer.push(pkt.subarray(0, 4));
	assert.equal(deframer.next(), null);
	deframer.push(pkt.subarray(4));
	const msg = deframer.next();
	assert.ok(msg);
	assert.equal(msg.length, 10);
	assert.equal(msg[5], 1);
});

test("Unkernel MIT profile formatting & browser device labels/blockers", () => {
	const reportText = formatProfile({
		version: 2,
		hz: 100,
		timeSampling: true,
		insnPeriod: 0,
		durationMs: 100,
		cpus: 1,
		totals: { user: 10, kernel: 2, idle: 8, insns: 0, dropped: 0, ticks: 20, missed: 0 },
		where: { file: 10, anon: 0, noName: 0, unknown: 0, named: 1, maxFiles: 64 },
		perCpu: [],
		comms: [],
		files: [],
		pages: [],
		sites: [],
		rows: [],
		procPages: [],
	});
	assert.match(reportText, /100/);

	assert.equal(typeof serialPortLabel({}), "string");
	assert.equal(typeof usbDeviceLabel({ vendorId: 0x1234, productId: 0x5678 }), "string");
	assert.equal(typeof webSerialBlocker(), "string");
	assert.equal(typeof webUsbBlocker(), "string");
	assert.equal(typeof webBluetoothBlocker(), "string");
});
