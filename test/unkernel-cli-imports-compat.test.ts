import assert from "node:assert/strict";
import test from "node:test";

import type { MemoryStage, UnkernelBootProgress } from "../src/core/boot-types.ts";
import * as cliImports from "../src/node/cli-imports.ts";

test("node/cli-imports exposes Unkernel-aligned lazy CLI runtime helpers", () => {
	assert.equal(typeof cliImports.createKernel, "function");
	assert.equal(typeof cliImports.fetchDistro, "function");
	assert.equal(typeof cliImports.nodeFs, "function");
	assert.equal(typeof cliImports.openDisk, "function");
	assert.equal(typeof cliImports.detectBinaryArch, "function");
	assert.equal(typeof cliImports.createJitHost, "function");
	assert.equal(typeof cliImports.createWorkerHost, "function");
	assert.equal(typeof cliImports.checkWorkerOptions, "function");
	assert.equal(typeof cliImports.encodeKernelSnapshot, "function");
	assert.equal(typeof cliImports.decodeKernelSnapshot, "function");
	assert.equal(typeof cliImports.formatProfile, "function");
	assert.equal(typeof cliImports.cliCamera, "function");
	assert.equal(typeof cliImports.cliSound, "function");
	assert.equal(typeof cliImports.cliSoundIn, "function");
	assert.equal(typeof cliImports.tailscaleArgs, "function");
	assert.equal(typeof cliImports.createImageFromKwsparse, "function");
	assert.equal(typeof cliImports.FakeSerialBackend, "function");
	assert.equal(typeof cliImports.FakeUsbBackend, "function");
	assert.equal(typeof cliImports.VirtualLeController, "function");
	assert.equal(typeof cliImports.FakeGattCentral, "function");
	assert.equal(typeof cliImports.fakeDemoPeripheral, "function");
});

test("UnkernelBootProgress and MemoryStage types compose cleanly", () => {
	const mem: MemoryStage = { memoryMiB: 256, memory64: true };
	const ev: UnkernelBootProgress = { stage: "memory", ...mem };
	assert.equal(ev.stage, "memory");
	assert.equal(ev.memoryMiB, 256);
});
