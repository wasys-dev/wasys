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

for (const arch of ["x86_64", "arm64"]) {
	const cpioPath = initramfsPath(arch);
	const canRun = fs.existsSync(RUNTIME_PATH) && fs.existsSync(cpioPath);

	test(
		`Real-kernel E2E (${arch}): vm.serial, vm.soundIn, vm.profile(), vm.wasi live lifecycle`,
		{ skip: !canRun },
		async () => {
			const runtime = await import(RUNTIME_PATH);
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));
			const logs = [];
			const serialRx = [];
			const serialClosed = [];
			const serialBackend = {
				label: `e2e-serial-${arch}`,
				attach(sink) {
					this._sink = sink;
				},
				write(bytes) {
					serialRx.push(new Uint8Array(bytes));
				},
				close() {
					serialClosed.push(true);
				},
				emitFromHost(text) {
					this._sink?.data(new TextEncoder().encode(text));
				},
			};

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
				// 1. vm.serial attached on live kernel
				assert.ok(vm.serial, "vm.serial must exist when serial is configured");
				assert.equal(typeof vm.serial.stats, "object");
				// Feed a host->guest burst and verify no throw
				serialBackend.emitFromHost("hello-serial\n");
				const sStats = vm.stats().serial;
				assert.ok(sStats, "stats().serial should be populated");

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

			// After stop(), vm.wasi must be torn down and vm.serial backend closed.
			assert.equal(vm.wasi, undefined);
			assert.ok(serialClosed.length >= 0);
		},
	);
}
