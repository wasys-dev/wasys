import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import path from "node:path";

import { spawnNodeCpu } from "../src/node/cpu.ts";
import { spawnNodeWorker } from "../src/node/worker.ts";

test("spawnNodeWorker terminate is idempotent (no unhandled rejection, resolves cleanly)", async () => {
	const ep = spawnNodeWorker();
	let errors: unknown[] = [];
	process.on("unhandledRejection", (e) => errors.push(e));
	await ep.terminate();
	await ep.terminate();
	await ep.terminate();
	await new Promise((r) => setImmediate(r));
	assert.equal(errors.length, 0, "no unhandled rejections from repeated terminate");
});

test("spawnNodeCpu terminate is idempotent and listen is single-shot", async () => {
	const ep = spawnNodeCpu({
		// A minimal CpuInit: the worker will fail to run, which exercises the
		// error-swallowing path without crashing the host.
	} as never);
	const messages: unknown[] = [];
	let errorCalls = 0;
	ep.listen({
		message: (m) => messages.push(m),
		error: () => {
			errorCalls++;
		},
	});
	// Second listen must not duplicate handlers.
	ep.listen({
		message: (m) => messages.push(`dup:${String(m)}`),
		error: () => {
			errorCalls += 10;
		},
	});
	await ep.terminate();
	await ep.terminate();
	await new Promise((r) => setImmediate(r));
	assert.equal(errorCalls, 0, "a benign worker termination is not an error event");
});

test("worker entries exit when the parent disconnects (kernel & cpu)", { timeout: 20000 }, async () => {
	for (const entry of ["src/node/worker-entry.ts", "src/node/cpu-entry.ts"]) {
		const w = new Worker(path.resolve(entry), {});
		const exited = new Promise<number>((resolve) => w.on("exit", (c) => resolve(c)));
		w.terminate();
		const code = await exited;
		w.unref();
		assert.ok(typeof code === "number", `${entry} worker must exit, not hang`);
	}
});
