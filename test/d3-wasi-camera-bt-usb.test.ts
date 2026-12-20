import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CameraHost } from "@wasys-dev/unkernel/core/internals";
import { createKernelOn } from "../src/core/kernel.ts";

describe("D3: vm.wasi, vm.camera, vm.bluetooth, and vm.usb contracts", () => {
	it("exposes vm.wasi server object when opts.wasi is enabled and closes it on stop()", async () => {
		let closed = 0;
		const stats = { started: 0, running: 0, threads: 0, failed: 0, requests: 0 };
		const vm = await createKernelOn(
			{
				name: "node",
				serveWasi: () => ({
					port: 1021,
					shared: false,
					stats,
					close() {
						closed++;
					},
				}),
			},
			{ wasi: true },
		);
		assert.equal(vm.wasi, undefined);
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
			close() {
				vm.finishWithExit({ kind: "stopped", code: 0 });
			},
		});
		assert.ok(vm.wasi);
		assert.equal(vm.wasi.port, 1021);
		assert.equal(vm.wasi.shared, false);
		assert.equal(vm.wasi.stats, stats);
		await vm.stop();
		assert.equal(closed, 1);
		assert.equal(vm.wasi, undefined);
	});

	it("wires vm.camera as a real CameraHost with format, streaming, and stats", async () => {
		const vm = await createKernelOn({ name: "node" }, { camera: true });
		assert.ok(vm.camera instanceof CameraHost);
		assert.equal(vm.camera.enabled, true);
		assert.equal(vm.camera.streaming, false);
		assert.equal(vm.camera.format, null);
		assert.deepEqual(vm.camera.stats, { starts: 0, stops: 0, frames: 0, blackFrames: 0 });
		await vm.stop();
	});

	it("wires vm.bluetooth and vm.usb cleanly with balanced shutdown", async () => {
		const vm = await createKernelOn({ name: "node" }, { bluetooth: true, usb: 2 });
		assert.ok(vm.bluetooth);
		assert.ok(vm.usb);
		assert.equal(vm.usb.stats.ports, 0);
		assert.equal(vm.usb.ports, 2);
		assert.equal(typeof vm.bluetooth.stats, "object");
		await vm.stop();
	});
});
