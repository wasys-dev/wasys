import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BluetoothBackend, BluetoothSink, UsbBackend } from "@wasys-dev/unkernel/core/internals";
import { createKernelOn } from "../src/core/kernel.ts";

describe("D4: vm.bluetooth and vm.usb real controller wiring", () => {
	it("routes BluetoothHost packets through AttachedRuntimeHandle.sendBluetooth and handles detach/stop", async () => {
		const sentToRuntime: unknown[] = [];
		const guestSent: Uint8Array[] = [];
		let btSink: BluetoothSink | undefined;
		let detached = 0;
		const backend: BluetoothBackend = {
			label: "mock-hci",
			attach(sink) {
				btSink = sink;
			},
			send(packet) {
				guestSent.push(packet.slice());
			},
			detach() {
				detached++;
			},
		};

		const vm = await createKernelOn({ name: "node" }, { bluetooth: { attach: backend } });
		vm.attachRuntime({
			machine: {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream(),
				closed: Promise.resolve(),
				close() {
					vm.finishWithExit({ kind: "stopped", code: 0 });
				},
			},
			write() {},
			resize() {},
			sendBluetooth(msg) {
				sentToRuntime.push(msg);
			},
			close() {
				vm.finishWithExit({ kind: "stopped", code: 0 });
			},
		});
		// Give async attach() microtask a turn.
		await new Promise((r) => setTimeout(r, 10));
		assert.ok(btSink, "BluetoothBackend.attach should have received a sink");

		// Simulate guest initializing, opening BT, and sending HCI Reset (H4: 01 03 0c 00).
		const hciReset = new Uint8Array([0x01, 0x03, 0x0c, 0x00]);
		vm.bluetooth!.receive({ op: "init" });
		vm.bluetooth!.receive({ op: "open", gen: 1 });
		vm.bluetooth!.receive({ op: "send", gen: 1, data: hciReset });
		assert.equal(guestSent.length, 1);
		assert.deepEqual(guestSent[0], hciReset);

		// Simulate controller sending HCI Command Complete event to guest.
		const evt = new Uint8Array([0x04, 0x0e, 0x04, 0x01, 0x03, 0x0c, 0x00]);
		btSink!.packet(evt);
		// BluetoothHost flushes BtUp[] batches in a microtask.
		await new Promise((r) => setTimeout(r, 10));
		assert.ok(sentToRuntime.length >= 1, "sendBluetooth should have received BtUp batch");
		const flat = sentToRuntime.flatMap((batch) => (Array.isArray(batch) ? batch : [batch]));
		const rxMsg = flat.find((m) => (m as { op?: string }).op === "rx") as { data?: Uint8Array } | undefined;
		assert.ok(rxMsg?.data);
		assert.deepEqual(rxMsg!.data, evt);

		await vm.stop();
		assert.equal(detached, 1);
	});

	it("attaches and detaches a UsbBackend on vm.usb and cleans up on stop()", async () => {
		let closed = 0;
		const backend: UsbBackend = {
			info: { label: "mock-usb", vendorId: 0x1234, productId: 0x5678 },
			async open() {},
			async controlTransferIn(setup) {
				const descType = (setup.value >>> 8) & 0xff;
				if (descType === 1) {
					// Minimal 18-byte USB 2.0 device descriptor.
					return {
						status: "ok",
						data: new Uint8Array([18, 1, 0x00, 0x02, 0, 0, 0, 64, 0x34, 0x12, 0x78, 0x56, 0x00, 0x01, 0, 0, 0, 1]),
					};
				}
				if (descType === 2) {
					// Minimal 9-byte configuration descriptor (1 config, 0 interfaces).
					return {
						status: "ok",
						data: new Uint8Array([9, 2, 9, 0, 0, 1, 0, 0x80, 50]),
					};
				}
				return { status: "ok", data: new Uint8Array(0) };
			},
			async controlTransferOut() {
				return { status: "ok", bytesWritten: 0 };
			},
			async transferIn() {
				return { status: "ok", data: new Uint8Array(0) };
			},
			async transferOut() {
				return { status: "ok", bytesWritten: 0 };
			},
			async clearHalt() {},
			async selectConfiguration() {},
			async claimInterface() {},
			async releaseInterface() {},
			async selectAlternateInterface() {},
			async reset() {},
			async close() {
				closed++;
			},
		};
		const vm = await createKernelOn({ name: "node" }, { usb: 2 });
		assert.equal(vm.usb!.ports, 2);
		const slot = await vm.usb!.attach(backend);
		assert.equal(typeof slot, "number");
		assert.equal(vm.usb!.slotOf(backend), slot);
		assert.equal(vm.usb!.state(slot).attached, true);
		await vm.usb!.detach(slot);
		assert.equal(vm.usb!.slotOf(backend), -1);
		assert.equal(vm.usb!.state(slot).attached, false);
		await vm.stop();
		assert.equal(closed, 1);
	});
});
