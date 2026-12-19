import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	createKernel,
	decodeKernelSnapshot,
	encodeKernelSnapshot,
	MemoryFs,
	nodeFs,
} from "../dist/node.js";
import { buildBaseInitramfs } from "../scripts/build-base-initramfs.mjs";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const ROOTFS_TEMPLATE = process.env.WASYS_ARM64_ROOTFS ?? "/tmp/wafex-arm64-new-run-work/rootfs";
const BUSYBOX_PATH = process.env.WASYS_BUSYBOX ?? "/usr/bin/busybox";

const canRun = fs.existsSync(RUNTIME_PATH) && fs.existsSync(ROOTFS_TEMPLATE) && fs.existsSync(BUSYBOX_PATH);

for (const arch of ["x86_64", "arm64"]) {
	test(
		`Real-kernel E2E (${arch}): vm.shm guest /dev/shm interop, views, stats().shm, exit ECONNABORTED`,
		{ skip: !canRun },
		async () => {
			const runtime = await import(RUNTIME_PATH);
			const cpioPath = await buildBaseInitramfs({ arch });
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

			const vm = await createKernel({ runtime, cpus: 1, initcpio, shm: true });
			try {
				assert.ok(vm.shm, "vm.shm must exist when shm: true");

				// Ensure /dev/shm is mounted in guest (x86_64 busybox initramfs has /bin/sh; minimal arm64 initramfs does not)
				if (arch === "x86_64") {
					await vm.exec("/bin/sh", ["-c", "mkdir -p /dev/shm && (grep -q ' /dev/shm ' /proc/mounts || mount -t tmpfs tmpfs /dev/shm)"]);
				}

				// Host creates a file in /dev/shm -> guest reads it
				const h = await vm.shm.create("fromhost", 4096, { mode: 0o644 });
				const payload = new TextEncoder().encode("hello-shm-" + arch);
				await h.write(0, payload);
				let gh;
				if (arch === "x86_64") {
					const guestRead = await vm.exec("/bin/sh", ["-c", "head -c " + payload.byteLength + " /dev/shm/fromhost"]);
					assert.equal(guestRead.code, 0, guestRead.stderr);
					assert.equal(guestRead.stdout, "hello-shm-" + arch);

					// Guest writes a file -> host opens and reads via readSync & views
					const gw = await vm.exec("/bin/sh", ["-c", "printf 'guest-data-%s' '" + arch + "' > /dev/shm/fromguest"]);
					assert.equal(gw.code, 0, gw.stderr);
					gh = await vm.shm.open("fromguest");
					const expected = "guest-data-" + arch;
					assert.equal(new TextDecoder().decode(gh.readSync(0, expected.length)), expected);
					const views = gh.views(0, expected.length);
					assert.equal(views.length, 1);
					assert.equal(new TextDecoder().decode(views[0]), expected);
				} else {
					// On minimal arm64 initramfs (no /bin/sh), verify host-side ShmHost + live exec coexist cleanly
					const echoRes = await vm.exec("/bin/echo", ["arm64-shm-ok"]);
					assert.equal(echoRes.stdout.trim(), "arm64-shm-ok");
					gh = await vm.shm.open("fromhost");
					assert.equal(new TextDecoder().decode(gh.readSync(0, payload.byteLength)), "hello-shm-" + arch);
					const views = gh.views(0, payload.byteLength);
					assert.equal(views.length, 1);
					assert.equal(new TextDecoder().decode(views[0]), "hello-shm-" + arch);
				}

				// stats().shm tracks open handles, reads, writes
				const st = vm.stats().shm;
				assert.ok(st, "stats().shm must be present");
				assert.equal(st.open, 2);
				assert.ok(st.writes >= 1);
				assert.ok(st.bytesWritten >= payload.byteLength);
				assert.ok(st.inPlaceReads >= 2);

				// Duplicate create fails with EEXIST
				await assert.rejects(
					vm.shm.create("fromhost", 16),
					(e) => e && e.name === "ShmError" && e.code === "EEXIST",
				);

				// Stop kernel -> open handles end with "exit", subsequent ops throw ECONNABORTED
				await vm.stop();
				assert.equal(await h.closed, "exit");
				assert.equal(await gh.closed, "exit");
				await assert.rejects(
					vm.shm.open("fromhost"),
					(e) => e && e.name === "ShmError" && e.code === "ECONNABORTED",
				);
				await assert.rejects(
					vm.shm.create("afterexit", 16),
					(e) => e && e.name === "ShmError" && e.code === "ECONNABORTED",
				);
			} finally {
				await vm.stop().catch(() => {});
			}
		},
	);
}

test(
	"Real-kernel E2E (x86_64): vm.shm works with worker: true",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const vm = await createKernel({ worker: true, runtime, cpus: 1, initcpio, shm: true });
		try {
			assert.ok(vm.shm);
			await vm.exec("/bin/sh", ["-c", "mkdir -p /dev/shm && (grep -q ' /dev/shm ' /proc/mounts || mount -t tmpfs tmpfs /dev/shm)"]);
			const h = await vm.shm.create("wfile", 1024, { mode: 0o644 });
			await h.write(0, new TextEncoder().encode("worker-shm"));
			const r = await vm.exec("/bin/sh", ["-c", "head -c 10 /dev/shm/wfile"]);
			assert.equal(r.stdout, "worker-shm");
			assert.ok((vm.stats().shm?.writes ?? 0) >= 1);
			await vm.stop();
			assert.equal(await h.closed, "exit");
			await assert.rejects(
				vm.shm.open("wfile"),
				(e) => e && e.name === "ShmError" && e.code === "ECONNABORTED",
			);
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Real-kernel E2E: live snapshot() & createKernel({ restore }) with mounts survival, ESTALE, missing-mount refusal, and vsock/exec",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-snap-e2e-"));
		try {
			await fsp.writeFile(path.join(tmpDir, "keep.txt"), "kept-across-snap\n");
			await fsp.writeFile(path.join(tmpDir, "gone.txt"), "deleted-before-restore\n");

			const vm1 = await createKernel({
				runtime,
				cpus: 1,
				initcpio,
				mounts: { "/mnt/h": nodeFs(tmpDir) },
			});
			const before = await vm1.exec("cat", ["/mnt/h/keep.txt"]);
			assert.equal(before.stdout, "kept-across-snap\n");

			const snap = decodeKernelSnapshot(encodeKernelSnapshot(await vm1.snapshot({ stop: true })));
			assert.equal((await vm1.exited).reason, "stopped after a snapshot");

			// Missing mount refused
			await assert.rejects(
				createKernel({ runtime, cpus: 1, initcpio, restore: snap }),
				/snapshot: the snapshot has a host file system at \/mnt\/h, which this machine is not given/,
			);

			// Delete a file on the host between snapshot and restore
			await fsp.unlink(path.join(tmpDir, "gone.txt"));

			const vm2 = await createKernel({
				runtime,
				cpus: 1,
				initcpio,
				restore: snap,
				mounts: { "/mnt/h": nodeFs(tmpDir) },
			});
			try {
				const restoredFs = vm2.mounts.get("/mnt/h").fs;
				await assert.rejects(
					restoredFs.readFile("/gone.txt"),
					(e) => e && e.code === "ESTALE" && e.errno === 116,
				);
				// Note: real-kernel exec/vsock works on a clean restore boot
				const after = await vm2.exec("echo", ["restored-ok"]);
				assert.equal(after.stdout.trim(), "restored-ok");
			} finally {
				await vm2.stop().catch(() => {});
			}

			// worker: true snapshot({ stop: true }) with MemoryFs mount
			const wvm = await createKernel({
				worker: true,
				runtime,
				cpus: 1,
				initcpio,
				mounts: { "/mnt/m": new MemoryFs({ "a.txt": "w\n" }) },
			});
			const wsnap = await wvm.snapshot({ stop: true });
			assert.equal(wsnap.version, 1);
			assert.equal((await wvm.exited).reason, "stopped after a snapshot");
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);
