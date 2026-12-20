import assert from "node:assert/strict";
import test from "node:test";

import { createWorkerHost } from "../src/core/worker-host.ts";
import type { FromWorker, ToWorker, WorkerEndpoint, WorkerPort } from "../src/core/worker-protocol.ts";
import { serveKernel } from "../src/core/worker-serve.ts";

test("serveKernel validates resize dims, sanitizes sync timeout, and tolerates closed port on exit", async () => {
	const posted: FromWorker[] = [];
	const resizes: Array<[number, number]> = [];
	const syncTimeouts: Array<number | undefined> = [];
	let portClosed = false;
	let listener!: (msg: ToWorker) => void;
	let resolveExit!: () => void;

	const port: WorkerPort = {
		post(msg) {
			if (portClosed) throw new Error("port closed");
			posted.push(msg);
		},
		listen(fn) {
			listener = fn;
		},
	};

	serveKernel(port, {
		async bootKernel() {
			return {
				resize(cols, rows) {
					resizes.push([cols, rows]);
				},
				async sync(timeoutMs) {
					syncTimeouts.push(timeoutMs);
					return true;
				},
				exited: new Promise((res) => {
					resolveExit = () => res({ code: 0, reason: "ok", kind: "halt" });
				}),
			};
		},
	});

	listener({ t: "boot", spec: { kernel: new Uint8Array(), initrd: null, memoryMiB: 64, statsIntervalMs: 0 } });
	await new Promise((r) => setTimeout(r, 15));

	listener({ t: "resize", cols: 0, rows: 24 });
	listener({ t: "resize", cols: -10, rows: 24 });
	listener({ t: "resize", cols: Number.NaN, rows: 24 });
	listener({ t: "resize", cols: 120, rows: 40 });
	assert.deepEqual(resizes, [[120, 40]]);

	listener({ t: "sync", id: 1, timeout: -5 });
	listener({ t: "sync", id: 2, timeout: Number.NaN });
	listener({ t: "sync", id: 3, timeout: 250 });
	await new Promise((r) => setTimeout(r, 15));
	assert.deepEqual(syncTimeouts, [undefined, undefined, 250]);

	portClosed = true;
	resolveExit();
	await new Promise((r) => setTimeout(r, 15));
});

test("createWorkerHost resolves pendingProfiles/pendingSyncs and drops listeners on exit", async () => {
	let handlers!: Parameters<WorkerEndpoint["listen"]>[0];
	const endpoint: WorkerEndpoint = {
		post(msg) {
			if (msg.t === "boot") {
				queueMicrotask(() => {
					handlers.message({
						t: "started",
						cmdline: "",
						memoryMiB: 64,
						memory64: false,
						stats: { idles: 0, yields: 0, switches: 0 },
						disks: [],
						skipped: [],
					});
				});
			}
		},
		listen(h) {
			handlers = h;
			queueMicrotask(() => handlers.message({ t: "ready", jspi: true }));
		},
		terminate() {},
	};

	const kernel = await createWorkerHost(endpoint, {
		kernel: new Uint8Array(),
		initrd: null,
		memoryMiB: 64,
		statsIntervalMs: 0,
	});
	let outputCalls = 0;
	let logCalls = 0;
	let statsCalls = 0;
	kernel.onOutput(() => outputCalls++);
	kernel.onLog(() => logCalls++);
	kernel.onStats(() => statsCalls++);

	const pProf = kernel.profile();
	const pSync = kernel.sync(500);
	handlers.exit();

	assert.equal(await pProf, undefined);
	assert.equal(await pSync, false);
	await kernel.exited;

	// Listeners must have been cleared on exit.
	handlers.message({ t: "output", bytes: new Uint8Array([65]) });
	handlers.message({ t: "log", msg: "late" });
	handlers.message({ t: "stats", stats: { idles: 1, yields: 0, switches: 0 }, disks: [] });
	assert.equal(outputCalls, 0);
	assert.equal(logCalls, 0);
	assert.equal(statsCalls, 0);
});
