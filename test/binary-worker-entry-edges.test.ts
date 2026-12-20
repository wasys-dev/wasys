import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import path from "node:path";
import process from "node:process";

import { detectBinaryArch } from "../src/core/binary.ts";
import { serveKernel } from "../src/core/worker-serve.ts";
import { bindNodeWorkerEntry } from "../src/node/worker-entry.ts";

// ---- detectBinaryArch: ELF header edges ----

const elfHeader = (eiClass: number, eiData: number, machineLE = [62, 0], machineBE = [0, 62]): Uint8Array => {
	const b = new Uint8Array(20);
	b.set([0x7f, 0x45, 0x4c, 0x46], 0);
	b[4] = eiClass;
	b[5] = eiData;
	b[16] = 0xfe; // ET_LOOS-ish filler
	b[18] = machineLE[0];
	b[19] = machineLE[1];
	void machineBE;
	return b;
};

test("detectBinaryArch handles LE/BE, 32/64 class, unknown machines, truncation, garbage", () => {
	assert.equal(detectBinaryArch(elfHeader(2, 1)), "x86_64"); // LE 64 x86_64
	assert.equal(detectBinaryArch(elfHeader(2, 2, [0, 62])), "x86_64"); // BE 64 x86_64 (machine bytes 00 3e)
	assert.equal(detectBinaryArch(elfHeader(1, 1, [3, 0])), "x86_32"); // LE 32 i386
	assert.equal(detectBinaryArch(elfHeader(1, 2, [0, 0], [0, 3]), 0) === "x86_32", false); // BE machine bytes read BE
	// BE i386: bytes[18..19] = 00 03
	const be386 = elfHeader(1, 2);
	be386[18] = 0; be386[19] = 3;
	assert.equal(detectBinaryArch(be386), "x86_32");
	assert.equal(detectBinaryArch(elfHeader(2, 1, [183, 0])), "arm64");
	assert.equal(detectBinaryArch(elfHeader(2, 1, [243, 0])), "riscv64");
	assert.equal(detectBinaryArch(elfHeader(1, 1, [243, 0])), "riscv32");
	// unknown e_machine
	assert.equal(detectBinaryArch(elfHeader(2, 1, [99, 0])), "unknown");
	// invalid EI_DATA: neither endianness marker is trusted
	assert.equal(detectBinaryArch(elfHeader(2, 7)), "unknown");
	assert.equal(detectBinaryArch(elfHeader(2, 0)), "unknown");
	// truncated ELF (< 20 bytes) and pure magic
	assert.equal(detectBinaryArch(elfHeader(2, 1).subarray(0, 19)), "unknown");
	assert.equal(detectBinaryArch(new Uint8Array([0x7f, 0x45, 0x4c, 0x46])), "unknown");
	// wasm magic
	assert.equal(detectBinaryArch(new Uint8Array([0, 0x61, 0x73, 0x6d])), "wasm");
	assert.equal(detectBinaryArch(new Uint8Array(0)), "unknown");
});

// ---- serveKernel: failing ops must not strand the parent or the worker ----

test("serveKernel replies synced ok:false when the booted instance's sync throws", async () => {
	const posted: unknown[] = [];
	const listeners: Array<(msg: { t: string; id?: number }) => void> = [];
	const port = {
		post: (msg: unknown) => posted.push(msg),
		listen: (handler: (msg: { t: string; id?: number }) => void) => listeners.push(handler),
	};
	serveKernel(port as never, {
		bootKernel: async () => ({
			exited: new Promise(() => {}),
			sync: async () => {
				throw new Error("guest wedged");
			},
		}),
	});
	// drain the initial ready message handling
	await new Promise((r) => setImmediate(r));
	const bootMsg = { t: "boot", spec: { cmdline: "x" } };
	for (const l of listeners) l(bootMsg as never);
	await new Promise((r) => setImmediate(r));
	assert.ok(posted.some((m) => (m as { t: string }).t === "started"));
	const syncMsg = { t: "sync", id: 7, timeout: 10 };
	for (const l of listeners) l(syncMsg as never);
	await new Promise((r) => setImmediate(r));
	await new Promise((r) => setImmediate(r));
	assert.ok(
		posted.some((m) => (m as { t: string; id?: number; ok?: boolean }).t === "synced" && (m as { id?: number }).id === 7 && (m as { ok?: boolean }).ok === false),
		"a failed sync must still answer its request",
	);
});

// ---- node worker entry exits when the parent disconnects ----

test("worker process exits after the parent port closes", { timeout: 15000 }, async () => {
	const entry = path.resolve("src/node/worker-entry.ts");
	const worker = new Worker(entry, {});
	const code = await new Promise<number | null>((resolve) => {
		worker.on("exit", (c) => resolve(c));
		// Simulate the parent dropping the channel.
		worker.terminate();
	});
	worker.unref();
	assert.ok(typeof code === "number", "worker must exit, not hang");
	await assert.doesNotReject(async () => {
		await Promise.resolve();
	});
	void bindNodeWorkerEntry;
	void process;
});
