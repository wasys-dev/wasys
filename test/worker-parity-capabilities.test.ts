import assert from "node:assert/strict";
import { test } from "node:test";

import { serveKernel } from "../src/core/worker-serve.ts";
import { WorkerKernel, type WorkerKernelTransport, type WorkerRpcMessage, type WorkerRpcRequest } from "../src/core/worker-kernel.ts";
import type { ProfileReport, VsockConnection } from "../src/core/types.ts";
import { TTY_PORT, VsockHost } from "../src/core/vsock.ts";

function makeMockTransport(handlers: {
	profile?: () => Promise<ProfileReport | undefined>;
	deviceStats?: () => Record<string, unknown>;
	vsock?: VsockHost;
}): WorkerKernelTransport {
	const listeners = new Set<(msg: WorkerRpcMessage) => void>();
	const emit = (msg: WorkerRpcMessage) => {
		for (const fn of listeners) fn(msg);
	};
	return {
		onMessage(cb) {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
		async postMessage(req: WorkerRpcRequest) {
			if (req.op === "boot" || req.op === "restart") {
				emit({ type: "reply", id: req.id, ok: true, result: { cmdline: "console=ttyS0" } });
				return;
			}
			if (req.op === "stop") {
				emit({ type: "reply", id: req.id, ok: true, result: { kind: "stopped", code: 0 } });
				return;
			}
			if (req.op === "profile") {
				const report = handlers.profile ? await handlers.profile() : undefined;
				emit({ type: "reply", id: req.id, ok: true, result: report });
				return;
			}
			if (req.op === "deviceStats") {
				emit({ type: "reply", id: req.id, ok: true, result: handlers.deviceStats?.() ?? {} });
				return;
			}
			emit({ type: "reply", id: req.id, ok: true });
		},
		getVsock() {
			return handlers.vsock;
		},
		async terminate() {
			listeners.clear();
		},
	};
}

test("WorkerKernel forwards profile(), soundIn state, and vsock.onKnock()", async () => {
	const fakeReport = { version: 2, samples: 42 } as unknown as ProfileReport;
	const vsock = new VsockHost();
	const transport = makeMockTransport({
		profile: async () => fakeReport,
		deviceStats: () => ({
			soundIn: { state: { rate: 48000, channels: 1, format: "s16le" }, capturing: true },
		}),
		vsock,
	});

	const vm = new WorkerKernel(transport, { vsock: true, soundIn: true, profile: { intervalMs: 10 } });
	await vm.boot();

	// 1. profile() returns the worker's real report instead of hardcoded undefined.
	const gotReport = await vm.profile();
	assert.deepEqual(gotReport, fakeReport);

	// 2. soundIn reflects worker deviceStats.
	assert.ok(vm.soundIn);
	assert.equal(vm.soundIn.capturing, true);
	assert.equal(vm.soundIn.state.channels, 1);

	// 3. vsock.onKnock() forwards cleanly to the underlying VsockHost.
	let knocks = 0;
	const off = vm.vsock!.onKnock!(TTY_PORT, () => { knocks++; });
	vsock.notifyKnock(TTY_PORT);
	assert.equal(knocks, 1);
	off();
	vsock.notifyKnock(TTY_PORT);
	assert.equal(knocks, 1);

	// Ensure vsock.connect/listen still exist on WorkerKernel.
	assert.equal(typeof vm.vsock!.connect, "function");
	assert.equal(typeof vm.vsock!.listen, "function");
	const _unused: ((c: VsockConnection) => void) | undefined = undefined;
	void _unused;

	await vm.stop();
});

test("serveWorker forwards instance.profile() report and handles throwing profile()", async () => {
	const sent: unknown[] = [];
	let onMsg: ((msg: unknown) => void) | undefined;
	const port = {
		post: (msg: unknown) => { sent.push(msg); },
		listen: (cb: (msg: unknown) => void) => { onMsg = cb; },
	};
	const fakeReport = { version: 2, samples: 7 } as unknown as ProfileReport;
	let shouldThrow = false;

	serveKernel(port as never, {
		bootKernel: async () => ({
			stop: async () => {},
			exited: new Promise(() => {}),
			profile: async () => {
				if (shouldThrow) throw new Error("boom");
				return fakeReport;
			},
		}) as never,
	});

	// Boot an instance first so instance is attached.
	onMsg!({ t: "boot", opts: {} });
	await new Promise((r) => setTimeout(r, 15));

	onMsg!({ t: "profile", id: 1 });
	await new Promise((r) => setTimeout(r, 15));
	assert.deepEqual(
		sent.find((m) => (m as { t?: string; id?: number }).t === "profile-result" && (m as { id?: number }).id === 1),
		{ t: "profile-result", id: 1, report: fakeReport },
	);

	shouldThrow = true;
	onMsg!({ t: "profile", id: 2 });
	await new Promise((r) => setTimeout(r, 15));
	assert.deepEqual(
		sent.find((m) => (m as { t?: string; id?: number }).t === "profile-result" && (m as { id?: number }).id === 2),
		{ t: "profile-result", id: 2 },
	);
});
