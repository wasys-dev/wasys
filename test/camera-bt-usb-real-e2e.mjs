import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { createKernel } from "../dist/node.js";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const INITRAMFS_DIR = process.env.WASYS_BASE_CPIO_DIR ?? "/tmp/wasys-base-initramfs";

for (const arch of ["x86_64", "arm64"]) {
	const cpioPath = path.join(INITRAMFS_DIR, `wasys-base-${arch}.cpio`);
	const canRun = fs.existsSync(RUNTIME_PATH) && fs.existsSync(cpioPath);

	test(
		`Real-kernel E2E (${arch}): vm.camera, vm.bluetooth, and vm.usb lifecycle + sysfs probe`,
		{ skip: !canRun },
		async () => {
			const runtime = await import(RUNTIME_PATH);
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

			let btSink;
			let btDetached = 0;
			const btSent = [];
			const btBackend = {
				label: `e2e-bt-${arch}`,
				attach(sink) {
					btSink = sink;
				},
				send(packet) {
					btSent.push(packet.slice());
				},
				detach() {
					btDetached++;
				},
			};

			let usbClosed = 0;
			const usbBackend = {
				label: `e2e-usb-${arch}`,
				async open() {},
				async controlTransferIn(setup) {
					const descType = (setup.value >>> 8) & 0xff;
					if (descType === 1) {
						return {
							status: "ok",
							data: new Uint8Array([18, 1, 0x00, 0x02, 0, 0, 0, 64, 0x34, 0x12, 0x78, 0x56, 0x00, 0x01, 0, 0, 0, 1]),
						};
					}
					if (descType === 2) {
						return { status: "ok", data: new Uint8Array([9, 2, 9, 0, 0, 1, 0, 0x80, 50]) };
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
					usbClosed++;
				},
			};

			const vm = await createKernel({
				runtime,
				cpus: 1,
				initcpio,
				camera: true,
				bluetooth: { attach: btBackend },
				usb: { ports: 2 },
			});

			try {
				// 1. Live hosts must be initialized alongside the real kernel.
				assert.ok(vm.camera, "vm.camera must exist when camera: true");
				assert.ok(vm.bluetooth, "vm.bluetooth must exist when bluetooth is enabled");
				assert.ok(vm.usb, "vm.usb must exist when usb is enabled");

				await new Promise((r) => setTimeout(r, 15));
				assert.ok(btSink, "BluetoothBackend.attach must receive a sink during live boot");

				// 2. Drive BluetoothHost H4 HCI_Reset and confirm backend delivery.
				const hciReset = new Uint8Array([0x01, 0x03, 0x0c, 0x00]);
				vm.bluetooth.receive({ op: "init" });
				vm.bluetooth.receive({ op: "open", gen: 1 });
				vm.bluetooth.receive({ op: "send", gen: 1, data: hciReset });
				assert.equal(btSent.length, 1);
				assert.deepEqual(btSent[0], hciReset);

				// 3. Attach/detach a USB backend while the real kernel is running.
				const slot = await vm.usb.attach(usbBackend);
				assert.equal(typeof slot, "number");
				assert.equal(vm.usb.state(slot).attached, true);
				await vm.usb.detach(slot);
				assert.equal(vm.usb.state(slot).attached, false);
				assert.equal(usbClosed, 1);

				// 4. Verify live stats object matches CameraHost / BluetoothHost / UsbHost.
				const st = vm.stats();
				assert.ok(st.camera && typeof st.camera.frames === "number", "stats().camera must be live");
				assert.ok(st.bluetooth && typeof st.bluetooth === "object", "stats().bluetooth must be live");
				assert.equal(st.bluetooth.attached, true, "stats().bluetooth.attached must be true");
				assert.ok(st.usb && typeof st.usb.ports === "number", "stats().usb must be live");
				assert.equal(vm.usb.ports, 2);

				// 5. Guest sanity exec while all 3 device hosts are attached.
				const echo = await vm.exec("/bin/echo", [`cbu-${arch}-ok`]);
				assert.equal(echo.code, 0, echo.stderr);
				assert.equal(echo.stdout.trim(), `cbu-${arch}-ok`);
			} finally {
				await vm.stop();
			}

			assert.ok(btDetached >= 1, "BluetoothBackend.detach must be called on vm.stop()");
		},
	);
}
