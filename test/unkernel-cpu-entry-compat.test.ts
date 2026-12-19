// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { CpuHooks, CpuInit, CpuMessage } from "@wasys-dev/unkernel/core/internals";
import { bindNodeCpuEntry } from "../src/node/cpu-entry.ts";
import { bindWebCpuEntry } from "../src/web/web-cpu-entry.ts";

test("bindNodeCpuEntry wires fd direct-read hook and forwards messages to runCpu", async () => {
	let onMessage: ((init: CpuInit) => void) | undefined;
	const posted: CpuMessage[] = [];
	let capturedHooks: CpuHooks | undefined;

	bindNodeCpuEntry(
		{
			once(_event, handler) {
				onMessage = handler;
			},
			postMessage(msg) {
				posted.push(msg);
			},
		},
		async (init, port, hooks) => {
			capturedHooks = hooks;
			port.post({ t: "ready", cpu: init.cpu });
		},
	);

	assert.ok(onMessage);
	onMessage({ cpu: 2 } as unknown as CpuInit);
	await new Promise((r) => setTimeout(r, 10));

	assert.deepEqual(posted, [{ t: "ready", cpu: 2 }]);
	assert.equal(typeof capturedHooks?.openDirectRead?.({ kind: "fd", fd: 3, size: 4096, blockSize: 512, readOnly: true }), "function");
	assert.equal(capturedHooks?.openDirectRead?.({ kind: "http", url: "https://example.com/disk.img", readOnly: true }), undefined);
});

test("bindWebCpuEntry registers once listener and posts fatal on runner rejection", async () => {
	let listener: ((e: { data: CpuInit }) => void) | undefined;
	let onceFlag = false;
	const posted: CpuMessage[] = [];

	bindWebCpuEntry(
		{
			addEventListener(type, fn, opts) {
				assert.equal(type, "message");
				onceFlag = opts.once;
				listener = fn;
			},
			postMessage(msg) {
				posted.push(msg);
			},
		},
		async () => {
			throw new Error("boom");
		},
	);

	assert.equal(onceFlag, true);
	assert.ok(listener);
	listener({ data: { cpu: 3 } as unknown as CpuInit });
	await new Promise((r) => setTimeout(r, 10));

	assert.equal(posted.length, 1);
	assert.equal(posted[0]?.t, "fatal");
	assert.ok(posted[0]?.t === "fatal" && posted[0].msg.startsWith("CPU 3: Error: boom"));
});

test("dist/node/cpu-entry.js and dist/web/web-cpu-entry.js exist after build", () => {
	const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
	assert.equal(existsSync(path.join(root, "dist/node/cpu-entry.js")), true);
	assert.equal(existsSync(path.join(root, "dist/web/web-cpu-entry.js")), true);
});
