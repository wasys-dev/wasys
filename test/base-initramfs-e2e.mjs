import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import test from "node:test";

import { createKernel, directBackend } from "../dist/node.js";
import { buildBaseInitramfs } from "../scripts/build-base-initramfs.mjs";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const ROOTFS_TEMPLATE = process.env.WASYS_ARM64_ROOTFS ?? "/tmp/wafex-arm64-new-run-work/rootfs";
const BUSYBOX_PATH = process.env.WASYS_BUSYBOX ?? "/usr/bin/busybox";

const canRun = fs.existsSync(RUNTIME_PATH) && fs.existsSync(ROOTFS_TEMPLATE) && fs.existsSync(BUSYBOX_PATH);

test(
	"Base initramfs E2E: busybox + wafex + kwtty-agent boots vmlinux.wasm and runs vm.exec() with FsTree mount & default vsock",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs();
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		let output = "";
		let ready = false;
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			// Omit vsock: true to verify default-on vsock parity with unkernel.
			net: directBackend(),
			mounts: {
				"/mnt/host": {
					"greeting.txt": "hello-fstree\n",
				},
			},
			onOutput: (chunk) => {
				output += new TextDecoder().decode(chunk);
				if (output.includes("Run /init as init process")) {
					ready = true;
				}
			},
		});

		try {
			const deadline = Date.now() + 20000;
			while (!ready && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.ok(ready, `Base initramfs did not reach /init; output=${output}`);
			assert.ok(vm.vsock, "vm.vsock should be enabled by default");

			const echoRes = await vm.exec("/bin/echo", ["wasys-base-ok"]);
			assert.equal(echoRes.code, 0, `echoRes=${JSON.stringify(echoRes)}`);
			assert.equal(echoRes.stdout.trim(), "wasys-base-ok");

			const unameRes = await vm.exec("/bin/uname", ["-a"]);
			assert.equal(unameRes.code, 0);
			assert.match(unameRes.stdout, /Linux/);

			const directCatRes = await vm.exec("/bin/cat", ["/mnt/host/greeting.txt"]);
			assert.equal(directCatRes.code, 0, `directCatRes=${JSON.stringify(directCatRes)}`);
			assert.equal(directCatRes.stdout.trim(), "hello-fstree");

			const shRes = await vm.exec("/bin/sh", ["-c", "echo SH_BUILTIN_OK"]);
			assert.equal(shRes.code, 0, `shRes=${JSON.stringify(shRes)}`);
			assert.equal(shRes.stdout.trim(), "SH_BUILTIN_OK");
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);
