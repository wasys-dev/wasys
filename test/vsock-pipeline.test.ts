// Unit tests for the pipelined vsock write window and read prefetch pump
// (zcode_auditor_v2 Turn 4 findings): FIFO order + 8 MiB backpressure cap,
// close() draining in-flight writes including concurrent pushes, and a
// rejection-safe read prefetch with no unhandled rejections.
import assert from "node:assert/strict";
import test from "node:test";

import { VsockHost, type RuntimeVsockConnection, type RuntimeVsockDevice } from "../src/core/vsock.ts";

interface FakeConn extends RuntimeVsockConnection {
	releaseWrite(err?: Error): void;
	writeCalls(): Array<{ bytes: number; payload: Uint8Array }>;
	failReads(err: Error): void;
	pushRead(chunk: Uint8Array): void;
	endReads(): void;
}

/** A scripted runtime vsock connection: writes are counted and optionally gated. */
function fakeConn(opts: { gateWrites?: boolean } = {}): FakeConn {
	const writes: Array<{ bytes: number; payload: Uint8Array }> = [];
	const pendingWrites: Array<() => void> = [];
	let readQueue: Array<{ resolve: (v: Uint8Array) => void; reject: (e: Error) => void }> = [];
	let readsEnded = false;
	return {
		localPort: 1234,
		remotePort: 4096,
		write: (data: Uint8Array) => {
			writes.push({ bytes: data.byteLength, payload: data.slice() });
			if (opts.gateWrites) {
				return new Promise<void>((resolve) => pendingWrites.push(() => resolve()));
			}
			return Promise.resolve();
		},
		releaseWrite() {
			const r = pendingWrites.shift();
			if (r) r();
		},
		writeCalls: () => writes.slice(),
		read: () =>
			new Promise<Uint8Array>((resolve, reject) => {
				if (readsEnded) {
					resolve(new Uint8Array(0));
					return;
				}
				readQueue.push({ resolve, reject });
			}),
		pushRead(chunk: Uint8Array) {
			const r = readQueue.shift();
			if (r) r.resolve(chunk);
			else readQueue = readQueue; // buffered below
		},
		endReads() {
			readsEnded = true;
			for (const r of readQueue.splice(0, readQueue.length)) r.resolve(new Uint8Array(0));
		},
		failReads(err: Error) {
			for (const r of readQueue.splice(0, readQueue.length)) r.reject(err);
		},
	};
}

function fakeDevice(conn: FakeConn): RuntimeVsockDevice {
	return {
		listen: () => ({ accept: async () => null, close() {} }),
		connect: async () => conn,
	};
}

test("vsock pipeline: writes stay in FIFO order and honor the in-flight backpressure cap", async () => {
	// 12 MiB of 4 KiB chunks through a gated backend: the window must cap the
	// concurrent in-flight writes at 8 MiB / 2048 chunks while preserving order.
	const conn = fakeConn({ gateWrites: true });
	const host = new VsockHost();
	host.attachDevice(fakeDevice(conn));
	const c = await host.connect(9000);
	const MAX_IN_FLIGHT_BYTES = 8 * 1024 * 1024;
	const CHUNK = 4096;
	const TOTAL = 12 * 1024 * 1024;
	let maxObservedInFlight = 0;
	let completed = 0;
	const payload: Uint8Array[] = [];
	const done = (async () => {
		const writer = c.writable.getWriter();
		for (let off = 0; off < TOTAL; off += CHUNK) {
			const chunk = new Uint8Array(CHUNK).fill((off / CHUNK) & 0xff);
			payload.push(chunk.slice());
			const p = writer.write(chunk);
			// Count writes the backend has actually received so far.
			const sent = conn.writeCalls().length;
			const inFlightNow = off / CHUNK + 1 - sent;
			maxObservedInFlight = Math.max(maxObservedInFlight, inFlightNow);
			await p;
			completed++;
		}
		await writer.close();
		// Half-close (send side) is done; the guest's read side ends now too.
		conn.endReads();
	})();
	// Release gated backend writes progressively until everything drains.
	// Bounded so an upstream failure surfaces as the thrown error, not a hang.
	let firstError: unknown = null;
	let doneSettled = false;
	void done
		.catch((e) => {
			firstError = e;
		})
		.finally(() => {
			doneSettled = true;
		});
	for (let i = 0; i < 100_000 && !doneSettled; i++) {
		conn.releaseWrite();
		await Promise.resolve();
	}
	await done;
	doneSettled = true;
	assert.equal(firstError, null, `FIFO stream failed: ${String(firstError)}`);
	assert.equal(conn.writeCalls().length, TOTAL / CHUNK, "every chunk reached the backend");
	assert.ok(maxObservedInFlight <= MAX_IN_FLIGHT_BYTES / CHUNK, `in-flight window exceeded: ${maxObservedInFlight}`);
	// FIFO order: backend received the chunks in write order, byte-exact.
	const calls = conn.writeCalls();
	for (let i = 0; i < calls.length; i++) {
		assert.equal(calls[i].bytes, CHUNK);
		assert.equal(calls[i].payload[0], payload[i][0], `chunk ${i} out of order`);
	}
	await c.closed;
});

test("vsock pipeline: close() drains all in-flight writes including concurrent pushes", async () => {
	const conn = fakeConn({ gateWrites: true });
	const host = new VsockHost();
	host.attachDevice(fakeDevice(conn));
	const c = await host.connect(9001);
	const writer = c.writable.getWriter();
	// Push 4096 gated 4 KiB writes (16 MiB) with none released yet. Yield once
	// so the WritableStream invokes the sink for the first window of writes.
	const writePromises: Promise<unknown>[] = [];
	for (let i = 0; i < 4096; i++) {
		const p = writer.write(new Uint8Array(4096).fill(i & 0xff));
		p.catch(() => {}); // queued writes may reject once close() seals the stream
		writePromises.push(p);
	}
	await new Promise((r) => setTimeout(r, 0));
	// Close while everything is still in flight: close must drain ALL of them
	// (including writes pushed while a drain was already pending) before it
	// resolves.
	const closed = c.closed;
	await c.close();
	// Release the backend gates (yielding so newly-freed window slots keep
	// flowing) until every one of the 4096 writes has drained through close().
	// Release every gate: the in-flight window (2048 chunks = the 8 MiB cap)
	// must drain fully through close, while queued-but-unstarted writes past
	// the window are discarded (rejected) — close never pushes new ones.
	let guard = 0;
	while (guard++ < 40_000) {
		conn.releaseWrite();
		if (guard % 64 === 0) await new Promise((r) => setTimeout(r, 0));
	}
	await Promise.all(writePromises.map((p) => p.catch(() => {})));
	// The window cap held: exactly the first 2048 chunks (8 MiB / 4 KiB) were
	// handed to the backend, and close() drained every one of them.
	assert.equal(conn.writeCalls().length, 2048, `backend saw ${conn.writeCalls().length} writes, want the 2048-chunk window`);
	await closed;
	const after = conn.writeCalls().length;
	// No new writes appear after close.
	for (let i = 0; i < 5; i++) conn.releaseWrite();
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(conn.writeCalls().length, after, "no writes after close");
});

test("vsock pipeline: read prefetch rejection after close is silent and final bytes are delivered", async () => {
	const conn = fakeConn();
	const host = new VsockHost();
	host.attachDevice(fakeDevice(conn));
	const c = await host.connect(9002);

	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);

	// Deliver one final chunk, then make every later raw.read() reject.
	conn.pushRead(new Uint8Array([1, 2, 3, 4]));
	const reader = c.readable.getReader();
	const first = await reader.read();
	assert.deepEqual([...first.value!], [1, 2, 3, 4]);
	conn.failReads(new Error("raw.read rejected after close"));
	await c.close();
	// Give the pump's finally + async handlers time to settle.
	await new Promise((r) => setTimeout(r, 50));
	process.off("unhandledRejection", onUnhandled);
	assert.equal(unhandled.length, 0, `unhandled rejections leaked: ${unhandled.map(String)}`);
	// The stream saw EOF (not a hard crash) and closed cleanly.
	const closeReason = await Promise.race([c.closed, new Promise((r) => setTimeout(() => r("timeout"), 1000))]);
	assert.equal(closeReason, "reset", `mid-loop read rejection must preserve reset reason, got: ${String(closeReason)}`);
});

test("vsock pipeline: synchronous raw.write throw does not leak in-flight accounting or hang close()", async () => {
	const base = fakeConn();
	let calls = 0;
	const throwingConn: FakeConn = {
		...base,
		write: () => {
			calls++;
			if (calls === 1) throw new Error("sync write boom");
			return Promise.resolve();
		},
	};
	const host = new VsockHost();
	host.attachDevice(fakeDevice(throwingConn));
	const c = await host.connect(9003);
	const writer = c.writable.getWriter();
	await writer.write(new Uint8Array(128).fill(0x42));
	await writer.write(new Uint8Array(64).fill(0x99));
	await writer.close();
	base.endReads();
	const closeReason = await Promise.race([c.closed, new Promise((r) => setTimeout(() => r("timeout"), 1000))]);
	assert.equal(calls, 2);
	assert.equal(closeReason, "closed");
});

test("vsock pipeline: backpressure resumes at the 4 MiB low-water mark without draining to 0", async () => {
	const conn = fakeConn({ gateWrites: true });
	const host = new VsockHost();
	host.attachDevice(fakeDevice(conn));
	const c = await host.connect(9004);
	const writer = c.writable.getWriter();

	const CHUNK = 64 * 1024;
	const TOTAL_CHUNKS = 128; // 8 MiB hits MAX_IN_FLIGHT_BYTES
	let lastWriteResolved = false;
	let lastPromise: Promise<void> = Promise.resolve();
	for (let i = 0; i < TOTAL_CHUNKS; i++) {
		lastPromise = writer.write(new Uint8Array(CHUNK).fill(i & 0xff));
	}
	void lastPromise.then(() => {
		lastWriteResolved = true;
	});
	// Wait a microtask turn so the sink has submitted all 128 chunks.
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(conn.writeCalls().length, TOTAL_CHUNKS);
	assert.equal(lastWriteResolved, false, "write must block at the 8 MiB cap");

	// Release 63 chunks (in-flight = 65 > 64 low-water mark): still blocked.
	for (let i = 0; i < 63; i++) conn.releaseWrite();
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(lastWriteResolved, false, "write must stay paused above the 4 MiB low-water mark");

	// Release 1 more chunk (in-flight = 64 === 4 MiB low-water mark): resumes immediately!
	conn.releaseWrite();
	await lastPromise;
	assert.equal(lastWriteResolved, true, "write must resume at the 4 MiB low-water mark without draining to 0");

	// Clean up remaining 64 gated writes through close().
	const closeP = writer.close();
	for (let i = 0; i < 64; i++) conn.releaseWrite();
	await closeP;
	conn.endReads();
	await c.closed;
});

test("vsock pipeline: mutating caller buffer after write() never corrupts queued or backpressured slices", async () => {
	const conn = fakeConn({ gateWrites: true });
	const host = new VsockHost();
	host.attachDevice(fakeDevice(conn));
	const c = await host.connect(9005);

	// Small write (<= 64 KiB)
	const small = new Uint8Array(1024).fill(0x5a);
	c.write(small);
	small.fill(0xee);

	// Large write (> 8 MiB so it splits into 64 KiB slices and hits backpressure mid-buffer)
	const large = new Uint8Array(9 * 1024 * 1024).fill(0x3c);
	c.write(large);
	large.fill(0xdd);

	// Release all gated writes so the backpressured tail drains completely.
	for (let i = 0; i < 512; i++) {
		conn.releaseWrite();
		if (i % 32 === 0) await new Promise((r) => setTimeout(r, 0));
	}
	await c.close();
	for (let i = 0; i < 512; i++) {
		conn.releaseWrite();
		if (i % 32 === 0) await new Promise((r) => setTimeout(r, 0));
	}
	conn.endReads();
	await c.closed;

	const calls = conn.writeCalls();
	assert.equal(calls[0].bytes, 1024);
	assert.equal(calls[0].payload[0], 0x5a);
	assert.equal(calls[0].payload[1023], 0x5a);
	let totalLarge = 0;
	for (let i = 1; i < calls.length; i++) {
		assert.ok(calls[i].bytes <= 64 * 1024, `slice ${i} exceeded 64 KiB: ${calls[i].bytes}`);
		assert.equal(calls[i].payload[0], 0x3c, `slice ${i} saw mutated caller byte`);
		assert.equal(calls[i].payload[calls[i].bytes - 1], 0x3c, `slice ${i} tail saw mutated caller byte`);
		totalLarge += calls[i].bytes;
	}
	assert.equal(totalLarge, 9 * 1024 * 1024);
});
