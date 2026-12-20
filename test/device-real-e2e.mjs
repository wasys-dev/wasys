import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { createKernel } from "../dist/node.js";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const INITRAMFS_DIR = process.env.WASYS_BASE_CPIO_DIR ?? "/tmp/wasys-base-initramfs";

function initramfsPath(arch) {
	return path.join(INITRAMFS_DIR, `wasys-base-${arch}.cpio`);
}

function makeSerialBackend(label) {
	const wrote = [];
	const hostQueue = [];
	let readWaiter = null;
	let closed = false;
	let openCount = 0;
	let closeCount = 0;
	return {
		wrote,
		get openCount() {
			return openCount;
		},
		get closeCount() {
			return closeCount;
		},
		info: { label },
		async open() {
			closed = false;
			openCount++;
		},
		async close() {
			closed = true;
			closeCount++;
			if (readWaiter) {
				const w = readWaiter;
				readWaiter = null;
				w(null);
			}
		},
		async read() {
			if (hostQueue.length > 0) return hostQueue.shift();
			if (closed) return null;
			return await new Promise((resolve) => {
				readWaiter = resolve;
			});
		},
		async write(data) {
			wrote.push(new TextDecoder().decode(data));
		},
		async setSignals() {},
		async getSignals() {
			return {
				dataCarrierDetect: true,
				clearToSend: true,
				ringIndicator: false,
				dataSetReady: true,
			};
		},
		pushFromHost(text) {
			const bytes = new TextEncoder().encode(text);
			if (readWaiter) {
				const w = readWaiter;
				readWaiter = null;
				w(bytes);
			} else {
				hostQueue.push(bytes);
			}
		},
	};
}

for (const arch of ["x86_64", "arm64"]) {
	const cpioPath = initramfsPath(arch);
	const canRun = fs.existsSync(RUNTIME_PATH) && fs.existsSync(cpioPath);

	test(
		`Real-kernel E2E (${arch}): vm.serial (bidirectional /dev/hvc1), vm.soundIn, vm.profile(), vm.wasi`,
		{ skip: !canRun },
		async () => {
			const runtime = await import(RUNTIME_PATH);
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));
			const logs = [];
			const serialBackend = makeSerialBackend(`e2e-serial-${arch}`);

			const vm = await createKernel({
				runtime,
				cpus: 1,
				initcpio,
				serial: { ports: 1, attach: [serialBackend] },
				soundIn: true,
				profile: true,
				wasi: true,
				log: (m) => logs.push(String(m)),
			});

			try {
				// 1. vm.serial real bidirectional TX/RX on port 0 (/dev/hvc1; /dev/hvc0 is boot console).
				assert.ok(vm.serial, "vm.serial must exist when serial is configured");
				assert.equal(vm.serial.stats.ports, 1);
				assert.equal(vm.serial.stats.probed, true);
				if (arch === "x86_64") {
					// Wait past SerialHost OPEN_DEBOUNCE_MS (30ms).
					await new Promise((r) => setTimeout(r, 120));
					assert.ok(serialBackend.openCount >= 1, "SerialBackend.open() must be invoked");

					const guestMsg = `HELLO_GUEST_${arch}`;
					const gw = await vm.exec("/bin/sh", ["-c", `printf '${guestMsg}\\n' > /dev/hvc1`]);
					assert.equal(gw.code, 0, gw.stderr);
					await new Promise((r) => setTimeout(r, 80));
					assert.ok(serialBackend.wrote.join("").includes(guestMsg), `expected guest write in ${JSON.stringify(serialBackend.wrote)}`);

					const hostMsg = `HELLO_HOST_${arch}`;
					serialBackend.pushFromHost(`${hostMsg}\n`);
					const gr = await vm.exec("/bin/sh", ["-c", "head -n 1 /dev/hvc1"]);
					assert.equal(gr.code, 0, gr.stderr);
					assert.equal(gr.stdout.trim(), hostMsg);

					assert.ok(vm.stats().serial.bytesIn > 0, "stats().serial.bytesIn must reflect host->guest bytes");
					assert.ok(vm.stats().serial.bytesOut > 0, "stats().serial.bytesOut must reflect guest->host bytes");
				}

				// 2. vm.soundIn backed by live SoundInHost
				assert.ok(vm.soundIn, "vm.soundIn must exist when soundIn: true");
				assert.equal(typeof vm.soundIn.capturing, "boolean");
				assert.ok(vm.soundIn.state, "vm.soundIn.state must be defined");
				assert.ok(vm.stats().soundIn, "stats().soundIn should be populated");

				// 3. vm.wasi exposed over vsock WASI_EXEC_PORT=1021
				assert.ok(vm.wasi, "vm.wasi must be exposed when wasi: true");
				assert.equal(vm.wasi.port, 1021);
				assert.equal(typeof vm.wasi.stats, "object");
				assert.equal(typeof vm.wasi.stats.started, "number");

				// 4. Guest exec sanity + live vm.profile() report
				const echo = await vm.exec("/bin/echo", [`e2e-${arch}-ok`]);
				assert.equal(echo.code, 0, echo.stderr);
				assert.equal(echo.stdout.trim(), `e2e-${arch}-ok`);

				const report = await vm.profile();
				if (report !== undefined) {
					assert.equal(report.version, 2);
					assert.equal(report.cpus, 1);
					assert.ok(report.totals);
				} else {
					assert.ok(
						logs.some((l) => l.includes("kw_prof")),
						"when vm.profile() returns undefined, kernel must log missing kw_prof",
					);
				}
			} finally {
				await vm.stop();
			}

			// After stop(), vm.wasi must be torn down and serial backend closed if opened.
			assert.equal(vm.wasi, undefined);
			if (arch === "x86_64") {
				assert.ok(serialBackend.closeCount >= 1, "SerialBackend.close() must run on vm.stop()");
			}
		},
	);
}
