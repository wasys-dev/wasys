import assert from "node:assert/strict";
import test from "node:test";

import {
	ConsoleRing,
	FakeSerialBackend,
	USB_MAX_PORTS,
	USB_PROTECTED_CLASSES,
	decodeSerialConfig,
	detectBinaryArch,
	encodeSerialConfig,
	h4Length,
	newConsoleRing,
} from "../src/core/index.ts";

test("gate2 thin-spot (bluetooth): h4Length covers HCI cmd/ACL/SCO/event packets and rejects invalid types", () => {
	// HCI Command (0x01): 1 type + 2 opcode + 1 plen + plen payload
	assert.equal(h4Length(new Uint8Array([0x01, 0x03, 0x0c, 0x00])), 4);
	assert.equal(h4Length(new Uint8Array([0x01, 0x03, 0x0c, 0x05])), 9);
	// Incomplete header returns 0
	assert.equal(h4Length(new Uint8Array([0x01, 0x03])), 0);
	// HCI ACL (0x02): 1 type + 2 handle + 2 LE len
	assert.equal(h4Length(new Uint8Array([0x02, 0x01, 0x00, 0x10, 0x00])), 21);
	// HCI SCO (0x03): 1 type + 2 handle + 1 len
	assert.equal(h4Length(new Uint8Array([0x03, 0x01, 0x00, 0x08])), 12);
	// HCI Event (0x04): 1 type + 1 event + 1 len
	assert.equal(h4Length(new Uint8Array([0x04, 0x0e, 0x04])), 7);
	// Unknown H4 packet type returns -1
	assert.equal(h4Length(new Uint8Array([0x09, 0x00, 0x00, 0x00])), -1);
});

test("gate2 thin-spot (serial): encodeSerialConfig/decodeSerialConfig round-trip and FakeSerialBackend", () => {
	for (const cfg of [
		{ dataBits: 8 as const, stopBits: 1 as const, parity: "none" as const, flowControl: "none" as const },
		{ dataBits: 7 as const, stopBits: 2 as const, parity: "odd" as const, flowControl: "hardware" as const },
		{ dataBits: 8 as const, stopBits: 1 as const, parity: "even" as const, flowControl: "none" as const },
	]) {
		const word = encodeSerialConfig(cfg);
		assert.equal(typeof word, "number");
		assert.deepEqual(decodeSerialConfig(115200, word), { baudRate: 115200, ...cfg });
	}

	const backend = new FakeSerialBackend();
	assert.equal(typeof backend.write, "function");
	assert.equal(typeof backend.close, "function");
	backend.close();
});

test("gate2 thin-spot (usb): protected class constants and max port bounds", () => {
	assert.ok(USB_MAX_PORTS >= 1);
	assert.ok(USB_PROTECTED_CLASSES.includes(0x09), "USB hubs (0x09) must be protected");
	assert.ok(USB_PROTECTED_CLASSES.includes(0x03), "USB HID (0x03) must be protected");
	assert.ok(USB_PROTECTED_CLASSES.includes(0x08), "USB mass storage (0x08) must be protected");
});

test("gate2 thin-spot (console): ConsoleRing wraps cleanly across multiple batches over SharedArrayBuffer", () => {
	const sab = newConsoleRing(64);
	const ring = new ConsoleRing(sab);
	const enc = new TextEncoder();
	const dec = new TextDecoder();

	assert.equal(ring.take(), null);
	for (let i = 0; i < 6; i++) {
		const msg = `line-${i}-abcdef`;
		const bytes = enc.encode(msg);
		assert.equal(ring.write(bytes, 0, bytes.byteLength, "wait"), 0);
		const batch = ring.take();
		assert.ok(batch, `batch ${i} produced output`);
		assert.equal(dec.decode(batch.bytes), msg);
	}
	assert.equal(ring.take(), null);
});

test("gate2 thin-spot (multi-arch): detectBinaryArch identifies Wasm and ELF e_machine values", () => {
	const makeElf = (machine: number) => {
		const b = new Uint8Array(20);
		b[0] = 0x7f; b[1] = 0x45; b[2] = 0x4c; b[3] = 0x46; // \x7fELF
		b[4] = machine === 40 ? 1 : 2; // ELFCLASS32 for arm32, ELFCLASS64 otherwise
		b[5] = 1; // little-endian
		b[18] = machine & 0xff;
		b[19] = (machine >> 8) & 0xff;
		return b;
	};
	assert.equal(detectBinaryArch(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])), "wasm");
	assert.equal(detectBinaryArch(makeElf(62)), "x86_64");
	assert.equal(detectBinaryArch(makeElf(183)), "arm64");
	assert.equal(detectBinaryArch(makeElf(40)), "arm32");
	assert.equal(detectBinaryArch(makeElf(243)), "riscv64");
});
