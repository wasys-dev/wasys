// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { test } from "node:test";

import { TTY_OPEN, TTY_FEATURE_CONNECT, TTY_OPENED, TtyFrameParser, connectGuest, encodeTtyFrame, PtyError } from "@wasys-dev/unkernel/core/internals";
import { TTY_PORT, VsockHost } from "../src/core/vsock.ts";

const LAZY_ACCEPT_TIMEOUT = "timed out connecting to guest vsock port 1022";

function ttyHost(host: VsockHost): Parameters<typeof connectGuest>[0] {
	return {
		guestCid: host.guestCid,
		connect: (port, opts) => host.connect(port, opts),
		listen() { throw new Error("unexpected listen"); },
		onKnock: (port, cb) => host.onKnock(port, cb),
		get stats() { return { ...host.stats(), violations: 0 }; },
	};
}

type Step = "refused" | "timeout" | "connected" | Error;

/** A runtime vsock device scripted per connect attempt, recording every call. */
function scriptedDevice(script: Step[], { deviceTimeoutMs = 5 } = {}) {
	const calls: Array<{ port: number; opts: { timeoutMs?: number } | undefined }> = [];
	let attempt = 0;
	return {
		calls,
		attempts: () => calls.length,
		async connect(port: number, opts?: { timeoutMs?: number }) {
			calls.push({ port, opts });
			const step = script[Math.min(attempt, script.length - 1)];
			attempt++;
			if (step instanceof Error) throw step;
			if (step === "refused") {
				await new Promise((r) => setTimeout(r, deviceTimeoutMs));
				throw new Error("connection refused by guest vsock");
			}
			if (step === "timeout") {
				// kwtty is listening but its lazily spawned accept worker has not
				// picked the request up yet: the runtime's own connect times out.
				await new Promise((r) => setTimeout(r, deviceTimeoutMs));
				throw new Error(LAZY_ACCEPT_TIMEOUT);
			}
			return makeRawGuestConnection();
		},
		listen(): never { throw new Error("unexpected listen"); },
		close(): void {},
	};
}

/** A raw connection answering the tty OPEN with an OPENED (CONNECT feature). */
function makeRawGuestConnection() {
	const parser = new TtyFrameParser();
	const out: Uint8Array[] = [];
	let wake: (() => void) | null = null;
	let ended = false;
	let resolveClosed!: () => void;
	const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
	const pump = () => {
		const w = wake;
		wake = null;
		w?.();
	};
	return {
		localPort: 49152,
		remotePort: TTY_PORT,
		closed,
		reset() {
			ended = true;
			resolveClosed();
			pump();
		},
		close() {
			ended = true;
			resolveClosed();
			pump();
		},
		async read(): Promise<Uint8Array> {
			for (;;) {
				const next = out.shift();
				if (next) return next;
				if (ended) return new Uint8Array(0);
				await new Promise<void>((r) => { wake = r; });
			}
		},
		async write(data: Uint8Array) {
			parser.push(data);
			for (let f = parser.next(); f; f = parser.next()) {
				if (f.type === TTY_OPEN) {
					const payload = new Uint8Array(14);
					const dv = new DataView(payload.buffer);
					dv.setUint16(0, 1, true); // version
					dv.setUint32(2, TTY_FEATURE_CONNECT, true);
					dv.setUint32(6, 421, true); // pid
					dv.setUint32(10, 3, true); // pts
					out.push(encodeTtyFrame(TTY_OPENED, payload));
					pump();
				}
			}
		},
	};
}

test("VsockHost.connect forwards the caller's deadline to the runtime device", async () => {
	const host = new VsockHost();
	const device = scriptedDevice(["connected"]);
	host.attachDevice(device);

	const sock = await host.connect(TTY_PORT, { timeout: 1500 });
	await sock.close();
	assert.equal(device.calls[0]!.port, TTY_PORT);
	assert.equal(device.calls[0]!.opts?.timeoutMs, 1500, "the caller's deadline becomes the device's timeoutMs");
});

test("a runtime connect timeout is retryable while the caller holds a deadline", async () => {
	const host = new VsockHost();
	const device = scriptedDevice([new Error(LAZY_ACCEPT_TIMEOUT)]);
	host.attachDevice(device);

	await assert.rejects(
		host.connect(TTY_PORT, { timeout: 5000 }),
		(err: Error) => {
			assert.equal((err as { code?: string }).code, "ECONNREFUSED", "same retryable class as a refusal");
			assert.match(err.message, /timed out connecting to guest vsock port 1022/);
			assert.equal((err as { cause?: Error }).cause?.message, LAZY_ACCEPT_TIMEOUT, "the original error is preserved as cause");
			return true;
		},
	);
	assert.equal(device.attempts(), 1, "VsockHost itself does not loop; retrying stays in the tty layer");
});

test("without a deadline the original timeout error is preserved, never rewritten", async () => {
	const host = new VsockHost();
	const device = scriptedDevice([new Error(LAZY_ACCEPT_TIMEOUT)]);
	host.attachDevice(device);

	await assert.rejects(
		host.connect(TTY_PORT),
		(err: Error) => {
			assert.notEqual((err as { code?: string }).code, "ECONNREFUSED", "deadline-less callers keep the raw error");
			assert.equal(err.message, LAZY_ACCEPT_TIMEOUT);
			return true;
		},
	);
	assert.equal(device.calls[0]!.opts, undefined, "no deadline, nothing forwarded");
});

test("refused -> transient timeout -> connected: one connection survives a lost handshake", async () => {
	const host = new VsockHost();
	const device = scriptedDevice(["refused", "timeout", "connected"]);
	host.attachDevice(device);

	const started = performance.now();
	const sock = await connectGuest(ttyHost(host), TTY_PORT, { timeout: 3000 });
	const elapsed = performance.now() - started;
	assert.ok(elapsed < 2500, `connects promptly via the existing retry loop (took ${elapsed.toFixed(0)}ms)`);
	assert.equal(sock.port, TTY_PORT);
	await sock.close();
	assert.equal(device.attempts(), 3, "all three attempts within one deadline");
});

test("a guest that never accepts still fails at the caller's own deadline", async () => {
	const host = new VsockHost();
	const device = scriptedDevice(["timeout"]);
	host.attachDevice(device);

	const started = performance.now();
	await assert.rejects(
		connectGuest(ttyHost(host), TTY_PORT, { timeout: 300 }),
		(err: Error) => {
			assert.ok(err instanceof PtyError, "the tty layer's deadline error, not a swallowed retry");
			assert.equal((err as PtyError).code, "ETIMEDOUT");
			return true;
		},
	);
	const elapsed = performance.now() - started;
	assert.ok(elapsed >= 280, `fails no earlier than the deadline (took ${elapsed.toFixed(0)}ms)`);
	assert.ok(elapsed < 2000, `and at it, without an inflated timeout (took ${elapsed.toFixed(0)}ms)`);
});

test("aborting the connect aborts promptly through the same paths", async () => {
	const host = new VsockHost();
	const device = scriptedDevice(["refused"]);
	host.attachDevice(device);

	const controller = new AbortController();
	setTimeout(() => controller.abort(), 30);
	const started = performance.now();
	await assert.rejects(
		connectGuest(ttyHost(host), TTY_PORT, { timeout: 5000, signal: controller.signal }),
		(err: Error) => {
			assert.ok(err instanceof PtyError);
			assert.equal((err as PtyError).code, "ABORTED");
			return true;
		},
	);
	const elapsed = performance.now() - started;
	assert.ok(elapsed < 1000, `abort wins over the deadline (took ${elapsed.toFixed(0)}ms)`);
	assert.equal(device.attempts(), 1, "no further attempts after abort");
});

test("non-transient device errors are neither retried nor rewritten", async () => {
	const host = new VsockHost();
	const device = scriptedDevice([new Error("vsock device exploded")]);
	host.attachDevice(device);

	await assert.rejects(
		connectGuest(ttyHost(host), TTY_PORT, { timeout: 3000 }),
		(err: Error) => {
			assert.equal(err.message, "vsock device exploded", "surfaced raw");
			return true;
		},
	);
	assert.equal(device.attempts(), 1, "fatal errors end the attempt immediately");
});

test("a plain refusal keeps its existing retry-then-connect behavior", async () => {
	const host = new VsockHost();
	const device = scriptedDevice(["refused", "connected"]);
	host.attachDevice(device);

	const sock = await connectGuest(ttyHost(host), TTY_PORT, { timeout: 3000 });
	await sock.close();
	assert.equal(device.attempts(), 2, "unchanged refusal handling");
});

test("a long deadline leaves time for multiple runtime attempts", async () => {
	const host = new VsockHost();
	const device = scriptedDevice(["connected"]);
	host.attachDevice(device);
	const sock = await host.connect(TTY_PORT, { timeout: 30000 });
	await sock.close();
	assert.equal(device.calls[0]?.opts?.timeoutMs, 5000);
});

test("timeouts outside the guest handshake are not retried", async () => {
	const host = new VsockHost();
	const unrelated = new Error("timed out reading device configuration");
	const device = scriptedDevice([unrelated]);
	host.attachDevice(device);
	await assert.rejects(host.connect(TTY_PORT, { timeout: 1500 }), (err) => err === unrelated);
});
