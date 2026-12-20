// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { MemoryFs, createKernel } from "../dist/node.js";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const INITRAMFS_DIR = process.env.WASYS_BASE_CPIO_DIR ?? "/tmp/wasys-base-initramfs";

function loadRuntimeIfAvailable() {
	if (!fs.existsSync(RUNTIME_PATH)) return null;
	return import(RUNTIME_PATH);
}

for (const arch of ["x86_64", "arm64"]) {
	const cpioPath = path.join(INITRAMFS_DIR, `wasys-base-${arch}.cpio`);
	const canRun = fs.existsSync(RUNTIME_PATH) && fs.existsSync(cpioPath);

	test(`mounts real E2E (${arch}): dynamic mount()/umount(), vm.mounts.size, guest read, and EBUSY guard`, { skip: !canRun }, async () => {
		const runtime = await loadRuntimeIfAvailable();
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const bootFs = new MemoryFs();
		await bootFs.writeFile("/boot.txt", new TextEncoder().encode(`boot-mount-${arch}`));

		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			mounts: { "/mnt/boot": bootFs },
			log: () => {},
		});
		try {
			// Wait for agent + verify initial boot mount is tracked in vm.mounts.
			const ready = await vm.exec("/bin/echo", ["mounts-e2e-ready"]);
			assert.equal(ready.exitCode ?? ready.code, 0);
			assert.equal(vm.mounts.size, 1, "expected 1 initial mount in vm.mounts");
			assert.ok(vm.mounts.has("/mnt/boot"));

			const bootRead = await vm.exec("/bin/cat", ["/mnt/boot/boot.txt"]);
			assert.equal(bootRead.exitCode ?? bootRead.code, 0);
			assert.equal(bootRead.stdout, `boot-mount-${arch}`);

			// Dynamic mount via vm.mount() + verify guest visibility and vm.mounts.size.
			const dynFs = new MemoryFs();
			await dynFs.writeFile("/hello.txt", new TextEncoder().encode(`dyn-mount-${arch}`));

			const handle = await vm.mount("/mnt/dyn", dynFs, { readOnly: true });
			assert.equal(handle.path, "/mnt/dyn");
			assert.equal(handle.readonly, true);
			assert.equal(handle.mounted, true);
			assert.equal(vm.mounts.size, 2, "expected vm.mounts.size === 2 after dynamic mount");
			assert.ok(vm.mounts.has("/mnt/dyn"));

			// Double-mount at same path must reject with EBUSY.
			await assert.rejects(
				() => vm.mount("/mnt/dyn", new MemoryFs()),
				(err) => err && (err.code === "EBUSY" || /already mounted/i.test(String(err.message))),
			);

			// Guest reads file served by the dynamically mounted MemoryFs.
			const dynRead = await vm.exec("/bin/cat", ["/mnt/dyn/hello.txt"]);
			assert.equal(dynRead.exitCode ?? dynRead.code, 0, `cat /mnt/dyn/hello.txt failed: ${dynRead.stderr}`);
			assert.equal(dynRead.stdout, `dyn-mount-${arch}`);

			// Unmount via handle.unmount() and verify vm.mounts.size decrements.
			await handle.unmount();
			assert.equal(handle.mounted, false);
			assert.equal(vm.mounts.size, 1, "expected vm.mounts.size === 1 after unmount");
			assert.equal(vm.mounts.has("/mnt/dyn"), false);
		} finally {
			await vm.stop().catch(() => {});
		}
	});
}
