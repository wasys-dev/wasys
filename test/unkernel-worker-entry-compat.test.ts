// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { FromWorker, ToWorker, WorkerBootSpec } from "../src/core/worker-protocol.ts";
import { serveKernel, type ServeKernelPlatform } from "../src/core/worker-serve.ts";
import { bindNodeWorkerEntry } from "../src/node/worker-entry.ts";
import { bindWebWorkerEntry } from "../src/web/web-worker-entry.ts";

test("serveKernel handles boot, input, sync, stop, and exit messages", async () => {
	const posted: FromWorker[] = [];
	let listener: ((msg: ToWorker) => void) | undefined;
	const writes: (Uint8Array | string)[] = [];
	let resolveExit!: (res: { code: number; reason: string; kind: "halt" }) => void;
	const exited = new Promise<{ code: number; reason: string; kind: "halt" }>((r) => {
		resolveExit = r;
	});

	serveKernel(
		{
			post: (msg) => posted.push(msg),
			listen: (h) => {
				listener = h;
			},
		},
		{
			bootKernel: async () => ({
				write: (d) => writes.push(d),
				sync: async () => true,
				stop: async () => resolveExit({ code: 0, reason: "halt", kind: "halt" }),
				stats: () => ({ idles: 1, yields: 2, switches: 3 }),
				exited,
			}),
		},
	);

	await new Promise((r) => setTimeout(r, 10));
	assert.equal(posted[0]?.t, "ready");
	assert.ok(listener);

	listener({
		t: "boot",
		spec: {
			kernel: new Uint8Array([0]),
			initrd: null,
			cmdline: "console=ttyS0",
			memoryMiB: 256,
			statsIntervalMs: 0,
		} as WorkerBootSpec,
	});
	await new Promise((r) => setTimeout(r, 10));
	assert.ok(posted.some((m) => m.t === "started" && m.cmdline === "console=ttyS0"));

	listener({ t: "input", data: "ls\n" });
	assert.deepEqual(writes, ["ls\n"]);

	listener({ t: "sync", id: 7 });
	await new Promise((r) => setTimeout(r, 10));
	assert.ok(posted.some((m) => m.t === "synced" && m.id === 7 && m.ok));

	listener({ t: "stop" });
	await new Promise((r) => setTimeout(r, 10));
	assert.ok(posted.some((m) => m.t === "exit" && m.result.code === 0));
});

test("bindNodeWorkerEntry and bindWebWorkerEntry wire default platform hooks", () => {
	let nodePlatform: ServeKernelPlatform | undefined;
	bindNodeWorkerEntry(
		{
			on() {},
			postMessage() {},
		},
		{},
		(_port, platform) => {
			nodePlatform = platform;
		},
	);
	assert.equal(typeof nodePlatform?.readFile, "function");
	assert.equal(typeof nodePlatform?.spawnCpu, "function");
	assert.equal(typeof nodePlatform?.spawnSampler, "function");

	let webPlatform: ServeKernelPlatform | undefined;
	bindWebWorkerEntry(
		{
			addEventListener() {},
			postMessage() {},
		},
		{},
		(_port, platform) => {
			webPlatform = platform;
		},
	);
	assert.equal(typeof webPlatform?.spawnCpu, "function");
	assert.equal(typeof webPlatform?.whyNoCpus, "function");
	assert.equal(typeof webPlatform?.openUsb, "function");
});

test("dist/node/worker-entry.js and dist/web/web-worker-entry.js exist after build", () => {
	const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
	assert.equal(existsSync(path.join(root, "dist/node/worker-entry.js")), true);
	assert.equal(existsSync(path.join(root, "dist/web/web-worker-entry.js")), true);
});
