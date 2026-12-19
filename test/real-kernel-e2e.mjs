import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createKernel, MemFs } from "../dist/node.js";
import { createKernel as createWasysUnkernel } from "../dist/unkernel-node.js";
import { createKernel as createUnkernel } from "@wasys-dev/unkernel";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const ARM64_INITCPIO = process.env.WASYS_ARM64_INITCPIO ?? "/tmp/wafex-arm64-new-run-work/initramfs.cpio";
const ARM64_ROOTFS_DIR = process.env.WASYS_ARM64_ROOTFS ?? "/tmp/wafex-arm64-new-run-work/rootfs";
const ABI_INITCPIO = process.env.WASYS_ABI_INITCPIO ?? "/tmp/test-new-kernel-abi.cpio";
const X86_64_ELF = process.env.WASYS_X86_64_ELF ?? "/tmp/wafex-x86-run-work/rootfs/x86-write-exit.elf";

const hasRuntime = fs.existsSync(RUNTIME_PATH);

async function collectOutput(bootFn, stopPredicate, timeoutMs = 15000) {
	let output = "";
	const vm = await bootFn((chunk) => {
		output += new TextDecoder().decode(chunk);
	});
	const deadline = Date.now() + timeoutMs;
	try {
		while (Date.now() < deadline) {
			if (stopPredicate(output)) {
				break;
			}
			await new Promise((r) => setTimeout(r, 50));
		}
		return { vm, output };
	} finally {
		await vm.stop().catch(() => {});
	}
}

test(
	"Real-kernel E2E: wasys createKernel executes arm64 ELF via wafex with virtio-blk, virtio-fs, input, gpu, sound, vsock, and net",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_INITCPIO) },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(ARM64_INITCPIO));
		const hostFs = new MemFs({ "/hello.txt": new TextEncoder().encode("from-wasys-virtio-fs\n") });
		const diskBacking = new Uint8Array(64 * 1024);
		diskBacking.set(new TextEncoder().encode("WASYSBLK"), 0);
		const blk = {
			sectorSize: 512,
			sizeBytes: diskBacking.byteLength,
			readOnly: true,
			async read(offset, length) {
				return diskBacking.subarray(offset, offset + length);
			},
		};

		const { output } = await collectOutput(
			(onOut) =>
				createKernel({
					runtime,
					cpus: 1,
					initcpio,
					disks: [blk],
					mounts: { "/mnt/host": { fs: hostFs, readOnly: false } },
					display: true,
					gpu: true,
					sound: true,
					vsock: true,
					net: { onFrame() {}, sendFrame() {} },
					onOutput: onOut,
				}),
			(out) => out.includes("BENCH syscall_getpid") && out.includes("=== PASS 2 ==="),
		);
		assert.match(output, /virtiofs virtio\d+: discovered new tag: mnt_host/);
		assert.match(output, /virtio_blk virtio\d+: \[vda\] 128 512-byte logical blocks/);
		assert.match(output, /input: Wasm Virtio Input/);
		assert.match(output, /BENCH int_sieve\s+ms=.*chk=0x00000000000245c5/);
		assert.match(output, /BENCH syscall_getpid\s+ms=.*chk=0x0000000000186a00/);
	},
);

test(
	"Real-kernel E2E: wasys createKernel executes x86_64 ELF via wafex inside vmlinux.wasm",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !fs.existsSync(X86_64_ELF) },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-x86-e2e-"));
		try {
			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			await fsp.copyFile(X86_64_ELF, path.join(rootfsDir, "x86-write-exit.elf"));
			const cpioPath = path.join(tmpDir, "initramfs.cpio");
			execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

			const { output } = await collectOutput(
				(onOut) =>
					createKernel({
						runtime,
						cpus: 1,
						initcpio,
						onOutput: onOut,
					}),
				(out) => out.includes("::vm-test::pass") || out.includes("FEX child exited") || out.includes("exitcode="),
			);
			assert.match(output, /Run \/init as init process/);
			assert.match(output, /FEX static PIE: exact guest output and exit status 7 verified/);
			assert.match(output, /::vm-test::pass/);
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

test(
	"Real-kernel E2E: wasys createKernel passes Linux ABI mmap/mprotect/PROT_NONE/getpid",
	{ skip: !hasRuntime || !fs.existsSync(ABI_INITCPIO) },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(ABI_INITCPIO));

		const { output } = await collectOutput(
			(onOut) =>
				createKernel({
					runtime,
					cpus: 1,
					initcpio,
					onOutput: onOut,
				}),
			(out) => out.includes("NEW_KERNEL_ABI_PASS"),
		);
		assert.match(output, /pid=1 mprotect=ok/);
		assert.match(output, /NEW_KERNEL_ABI_PASS/);
	},
);

test(
	"Real-kernel E2E: wasys/unkernel and @wasys-dev/unkernel (backend: 'wasys') both execute real vmlinux.wasm ABI",
	{ skip: !hasRuntime || !fs.existsSync(ABI_INITCPIO) },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(ABI_INITCPIO));

		for (const boot of [createWasysUnkernel, createUnkernel]) {
			const { output } = await collectOutput(
				(onOut) =>
					boot({
						backend: "wasys",
						runtime,
						cpus: 1,
						initcpio,
						onOutput: onOut,
					}),
				(out) => out.includes("NEW_KERNEL_ABI_PASS"),
			);
			assert.match(output, /NEW_KERNEL_ABI_PASS/);
		}
	},
);
