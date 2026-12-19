import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import test from "node:test";

import { createKernel, MemFs } from "../dist/node.js";
import { createKernel as createUnkernel } from "@wasys-dev/unkernel";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const ARM64_INITCPIO = process.env.WASYS_ARM64_INITCPIO ?? "/tmp/wafex-arm64-run-work/initramfs.cpio";
const X86_64_INITCPIO = process.env.WASYS_X86_64_INITCPIO ?? "/tmp/wafex-x86-run-work/initramfs.cpio";

const hasRuntime = fs.existsSync(RUNTIME_PATH);

async function collectOutput(bootFn, timeoutMs = 15000) {
	let output = "";
	const vm = await bootFn((chunk) => {
		output += new TextDecoder().decode(chunk);
	});
	const deadline = Date.now() + timeoutMs;
	try {
		while (Date.now() < deadline) {
			if (output.includes("Linux version") || output.includes("Run /init") || output.includes("FEX") || output.length > 256) {
				break;
			}
			await new Promise((r) => setTimeout(r, 50));
		}
		return { vm, output };
	} finally {
		await vm.stop().catch(() => {});
	}
}

test("Real-kernel E2E: wasys createKernel boots arm64 initcpio with virtio-blk and virtio-fs", { skip: !hasRuntime || !fs.existsSync(ARM64_INITCPIO) }, async () => {
	const runtime = await import(RUNTIME_PATH);
	const initcpio = new Uint8Array(await fsp.readFile(ARM64_INITCPIO));
	const hostFs = new MemFs();
	hostFs.writeFile("/hello.txt", new TextEncoder().encode("from-wasys-virtio-fs\n"));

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

	const { output } = await collectOutput((onOut) =>
		createKernel({
			runtime,
			cpus: 1,
			initcpio,
			disks: [blk],
			mounts: { "/mnt/host": { fs: hostFs, readOnly: false } },
			onOutput: onOut,
		}),
	);
	assert.ok(output.length > 0, `expected real kernel output, got empty string`);
	assert.match(output, /Linux version/);
});

test("Real-kernel E2E: wasys createKernel boots x86_64 initcpio", { skip: !hasRuntime || !fs.existsSync(X86_64_INITCPIO) }, async () => {
	const runtime = await import(RUNTIME_PATH);
	const initcpio = new Uint8Array(await fsp.readFile(X86_64_INITCPIO));

	const { output } = await collectOutput((onOut) =>
		createKernel({
			runtime,
			cpus: 1,
			initcpio,
			onOutput: onOut,
		}),
	);
	assert.ok(output.length > 0, `expected real x86_64 kernel output, got empty string`);
	assert.match(output, /Linux version/);
});

test("Real-kernel E2E: @wasys-dev/unkernel (backend: 'wasys') boots real vmlinux.wasm", { skip: !hasRuntime || !fs.existsSync(ARM64_INITCPIO) }, async () => {
	const runtime = await import(RUNTIME_PATH);
	const initcpio = new Uint8Array(await fsp.readFile(ARM64_INITCPIO));

	const { output } = await collectOutput((onOut) =>
		createUnkernel({
			backend: "wasys",
			runtime,
			cpus: 1,
			initcpio,
			onOutput: onOut,
		}),
	);
	assert.ok(output.length > 0, `expected real kernel output via @wasys-dev/unkernel, got empty string`);
	assert.match(output, /Linux version/);
});
