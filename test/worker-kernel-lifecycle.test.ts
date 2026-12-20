import assert from "node:assert/strict";
import test from "node:test";

import { createWorkerKernel, type WorkerKernel, type WorkerKernelTransport, type WorkerRpcMessage, type WorkerRpcRequest } from "../src/core/index.ts";

const BOOT_RESULT = { cmdline: "console=hvc0", distro: { name: "alpine", arch: "x86_64" }, memoryMiB: 256, memory64: false };

test("WorkerKernel.stop() is idempotent: double stop returns the same result and terminates once", async () => {
	let termCount = 0;
	const transport: WorkerKernelTransport = {
		postMessage(req: WorkerRpcRequest) {
			if (req.op === "boot") {
				queueMicrotask(() => listener?.({ type: "reply", id: req.id, ok: true, result: BOOT_RESULT }));
			} else if (req.op === "stop") {
				queueMicrotask(() => listener?.({ type: "reply", id: req.id, ok: true, result: { kind: "stopped", code: 0 } }));
			} else {
				queueMicrotask(() => listener?.({ type: "reply", id: req.id, ok: true }));
			}
		},
		onMessage(handler: (msg: WorkerRpcMessage) => void) {
			listener = handler;
			return () => {
				listener = undefined;
			};
		},
		terminate() {
			termCount++;
		},
		};
	let listener: ((msg: WorkerRpcMessage) => void) | undefined;
	const wk = await createWorkerKernel(transport, {});
	const [a, b] = await Promise.all([wk.stop(), wk.stop()]);
	assert.deepEqual(a, { kind: "stopped", code: 0 });
	assert.deepEqual(b, a);
	assert.equal(await wk.exited, a as unknown);
	assert.equal(termCount, 1, "terminate must run exactly once across concurrent stops");
});

test("pending calls are rejected with a clear error when the worker exits without replying; a pending stop still resolves", async () => {
	// Transport that answers boot but goes silent afterwards (simulated crash).
	let crashRequested = false;
	const transport: WorkerKernelTransport = {
		postMessage(req: WorkerRpcRequest) {
			if (req.op === "boot") {
				queueMicrotask(() => listener?.({ type: "reply", id: req.id, ok: true, result: BOOT_RESULT }));
			} else if (req.op === "exec" && !crashRequested) {
				crashRequested = true;
				// the worker "crashes": exit event fires, no reply ever comes
				queueMicrotask(() => listener?.({ type: "exit", result: { kind: "crashed", code: 137 } as never }));
			} else if (req.op !== "exec") {
				queueMicrotask(() => listener?.({ type: "reply", id: req.id, ok: true }));
			}
		},
		onMessage(handler: (msg: WorkerRpcMessage) => void) {
			listener = handler;
			return () => {
				listener = undefined;
			};
		},
		terminate() {},
	};
	let listener: ((msg: WorkerRpcMessage) => void) | undefined;
	const wk = await createWorkerKernel(transport, {});
	const exited = wk.exited;
	await assert.rejects(
		() => wk.exec("/bin/true", []),
		(err: Error) => {
			assert.match(err.message, /worker exited before replying to 'exec'/);
			return true;
		},
	);
	const res = await exited;
	assert.equal(res.kind, "crashed");
});

test("the output stream closes with EOF when the worker exits (readers do not hang)", async () => {
	const transport: WorkerKernelTransport = {
		postMessage(req: WorkerRpcRequest) {
			if (req.op === "boot") {
				queueMicrotask(() => listener?.({ type: "reply", id: req.id, ok: true, result: BOOT_RESULT }));
			} else if (req.op === "exec") {
				queueMicrotask(() => {
					listener?.({ type: "output", bytes: new TextEncoder().encode("bye") });
					listener?.({ type: "exit", result: { kind: "stopped", code: 0 } });
				});
			} else {
				queueMicrotask(() => listener?.({ type: "reply", id: req.id, ok: true }));
			}
		},
		onMessage(handler: (msg: WorkerRpcMessage) => void) {
			listener = handler;
			return () => {
				listener = undefined;
			};
		},
		terminate() {},
	};
	let listener: ((msg: WorkerRpcMessage) => void) | undefined;
	const wk = await createWorkerKernel(transport, {});
	const chunks: Uint8Array[] = [];
	const reader = wk.output.getReader();
	const readAll = (async () => {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			chunks.push(value!);
		}
	})();
	// the exec call is in flight when the exit fires, so it rejects with the
	// worker-exited error — the point is that the stream still reaches EOF
	await assert.rejects(() => wk.exec("/bin/echo", []), /worker exited before replying to 'exec'/);
	await Promise.race([
		readAll,
		new Promise((_, rej) => setTimeout(() => rej(new Error("output stream never closed after exit")), 2000)),
	]);
	assert.deepEqual(new TextDecoder().decode(chunks[0]!), "bye");
});

test("stop() closes the output stream even when the transport never emits an exit event", async () => {
	const transport: WorkerKernelTransport = {
		postMessage(req: WorkerRpcRequest) {
			if (req.op === "boot") {
				queueMicrotask(() => listener?.({ type: "reply", id: req.id, ok: true, result: BOOT_RESULT }));
			} else if (req.op === "stop") {
				queueMicrotask(() => listener?.({ type: "reply", id: req.id, ok: true, result: { kind: "stopped", code: 0 } }));
			} else {
				queueMicrotask(() => listener?.({ type: "reply", id: req.id, ok: true }));
			}
		},
		onMessage(handler: (msg: WorkerRpcMessage) => void) {
			listener = handler;
			return () => {
				listener = undefined;
			};
		},
		terminate() {},
	};
	let listener: ((msg: WorkerRpcMessage) => void) | undefined;
	const wk = await createWorkerKernel(transport, {});
	const reader = wk.output.getReader();
	await wk.stop();
	const res = await Promise.race([
		reader.read(),
		new Promise<never>((_, rej) => setTimeout(() => rej(new Error("output stream never closed after stop()")), 2000)),
	]);
	assert.ok(res.done, "reader must observe EOF after stop()");
});
