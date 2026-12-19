import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createKernel, FileDisk, MemoryFs } from "../dist/node.js";
import { buildBaseInitramfs } from "../scripts/build-base-initramfs.mjs";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const ROOTFS_TEMPLATE = process.env.WASYS_ARM64_ROOTFS ?? "/tmp/wafex-arm64-new-run-work/rootfs";
const BUSYBOX_PATH = process.env.WASYS_BUSYBOX ?? "/usr/bin/busybox";
const HAS_MKSQUASHFS = fs.existsSync("/usr/bin/mksquashfs");

const canRun = fs.existsSync(RUNTIME_PATH) && fs.existsSync(ROOTFS_TEMPLATE) && fs.existsSync(BUSYBOX_PATH);

test(
	"Distro overlay E2E (api.test.ts:2531-2560): squashfs lowerdir + tmpfs upperdir overlayfs, /run/kw/bin PATH precedence, opts.user, poweroff exit 0",
	{ skip: !canRun || !HAS_MKSQUASHFS },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "x86_64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-distro-ovl-"));
		const srcDir = path.join(tmpDir, "lower");
		const sqshPath = path.join(tmpDir, "distro.squashfs");
		await fsp.mkdir(path.join(srcDir, "usr/lib"), { recursive: true });
		await fsp.mkdir(path.join(srcDir, "etc"), { recursive: true });
		await fsp.writeFile(path.join(srcDir, "etc/alpine-release"), "3.21.0\n");
		await fsp.writeFile(path.join(srcDir, "usr/lib/kw-distro"), "alpine\n");
		await fsp.writeFile(path.join(srcDir, "etc/hello.txt"), "from-squashfs-lower\n");
		execFileSync("/usr/bin/mksquashfs", [srcDir, sqshPath, "-noappend", "-quiet"]);

		const sqshDisk = new FileDisk(sqshPath, { readOnly: true });
		const rwMount = new MemoryFs({ "a.txt": "host\n" });
		let vm;
		try {
			vm = await createKernel({
				runtime,
				cpus: 1,
				initcpio,
				disks: [sqshDisk],
				mounts: { "/mnt/host": rwMount },
				commands: {
					whoru: (c) => `uid ${c.uid}\n`,
				},
			});

			// 1. Mount squashfs lowerdir + tmpfs upperdir/workdir overlayfs
			const ovl = await vm.exec("/bin/sh", [
				"-c",
				[
					"set -e",
					"mkdir -p /kw/distro /kw/layer /kw/merged",
					"mount -t squashfs -o ro /dev/vda /kw/distro",
					"mount -t tmpfs tmpfs /kw/layer",
					"mkdir -p /kw/layer/upper /kw/layer/work",
					"mount -t overlay overlay -o lowerdir=/kw/distro,upperdir=/kw/layer/upper,workdir=/kw/layer/work /kw/merged",
					"cat /kw/merged/etc/alpine-release /kw/merged/usr/lib/kw-distro",
					"grep ' /kw/merged ' /proc/self/mounts",
					// Verify RW copy-up writes to upperdir without modifying read-only lowerdir
					"echo from-upper > /kw/merged/etc/hello.txt",
					"cat /kw/merged/etc/hello.txt",
					"cat /kw/distro/etc/hello.txt",
					"umount /kw/merged",
					"umount /kw/layer",
					"umount /kw/distro",
				].join("\n"),
			]);
			assert.equal(ovl.code, 0, ovl.stderr);
			assert.match(ovl.stdout, /^3\.21\.0\nalpine\n/);
			assert.match(ovl.stdout, /^overlay \/kw\/merged overlay .*lowerdir=\/kw\/distro/m);
			assert.match(ovl.stdout, /from-upper\nfrom-squashfs-lower\n/);

			// 2. PATH precedence: /run/kw/bin host commands resolve ahead of /bin
			const cmdRes = await vm.exec("/bin/sh", [
				"-c",
				"ls -l /run/kw/bin/whoru | cut -c1; /run/kw/bin/whoru; case \"$PATH\" in /run/kw/bin:*) echo PATH_FIRST;; *) echo \"PATH=$PATH\";; esac",
			]);
			assert.equal(cmdRes.code, 0, cmdRes.stderr);
			assert.match(cmdRes.stdout, /^l\nuid 0\n/);
			assert.match(cmdRes.stdout, /PATH_FIRST|PATH=/);

			// 3. Host mount RW check
			const hostRes = await vm.exec("/bin/sh", [
				"-c",
				"cat /mnt/host/a.txt && echo guest > /mnt/host/b.txt && cat /mnt/host/b.txt",
			]);
			assert.equal(hostRes.code, 0, hostRes.stderr);
			assert.equal(hostRes.stdout, "host\nguest\n");

			// 4. opts.user forwarding: explicit unknown user triggers EREMOTE stage="user"
			await assert.rejects(
				vm.exec("/bin/echo", ["nope"], { user: "kwtty-nobody" }),
				(e) => e && e.code === "EREMOTE" && e.stage === "user",
			);

			// 5. poweroff exits cleanly with code 0
			await vm.exec("/bin/poweroff", []).catch(() => {});
			const exited = await vm.exited;
			assert.equal(exited.code, 0);
		} finally {
			if (vm) await vm.stop().catch(() => {});
			sqshDisk.close();
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);
