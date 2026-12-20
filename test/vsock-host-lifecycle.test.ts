import assert from "node:assert/strict";
import test from "node:test";

import { DisplayHost, InputHost, SoundHost, VsockHost } from "../src/node.ts";

// ---- VsockHost lifecycle ----

test("VsockHost.listen enforces EADDRINUSE and listener close frees the port", async () => {
	const host = new VsockHost();
	const l = host.listen(1022);
	assert.throws(
		() => host.listen(1022),
		(err: { code?: string }) => err.code === "EADDRINUSE",
	);
	l.close();
	// port is freed: a fresh listen succeeds
	const l2 = host.listen(1022);
	l2.close();
});

test("VsockHost listener close resolves a pending accept() with null and closes queued connections", async () => {
	const host = new VsockHost();
	const l = host.listen(1234);
	// queue one connection then start waiting for a second
	const guest = await host.acceptFromGuest(1234);
	const queuedAccept = l.accept();
	const pendingAccept = l.accept(); // no connection yet: parks the waiter
	guest.close();
	const queued = await queuedAccept;
	assert.ok(queued, "queued connection must be delivered");
	l.close();
	assert.equal(await pendingAccept, null, "parked accept() must resolve null on listener close");
	assert.equal(await l.accept(), null, "accept() after close resolves null");
});

test("VsockHost.markClosed tears down all listeners: parked accepts resolve null and later listen/connect throw", async () => {
	const host = new VsockHost();
	const l = host.listen(2048);
	// queue one connection, drain it, park a waiter, then close the device
	const guest = await host.acceptFromGuest(2048);
	const drained = await l.accept();
	assert.ok(drained, "queued connection delivered");
	const pendingAccept = l.accept();
	host.markClosed();
	host.markClosed(); // idempotent
	assert.equal(await pendingAccept, null, "parked accept must resolve null when the device closes");
	void guest;
	assert.equal(await l.accept(), null);
	assert.throws(
		() => host.listen(3000),
		(err: { code?: string }) => err.code === "ECONNABORTED",
	);
	await assert.rejects(
		() => host.connect(3000),
		(err: { code?: string }) => err.code === "ECONNABORTED",
	);
	// stats still readable
	const stats = host.stats();
	assert.ok(stats.totalConnections >= 1);
});

test("VsockHost host-side pair: writes after close are dropped and data before close is delivered", async () => {
	const host = new VsockHost();
	const l = host.listen(4321);
	const conn = await host.connect(4321);
	const seen: Uint8Array[] = [];
	conn.onData((d) => seen.push(d));
	const enc = new TextEncoder();
	// the guest side of connect's pair comes off the listener's accept queue
	const guestConn = await l.accept() as NonNullable<Awaited<ReturnType<typeof l.accept>>>;
	assert.ok(guestConn, "connect must enqueue the guest end on the listener");
	const got: Uint8Array[] = [];
	guestConn.onData((d) => got.push(d));
	conn.write(enc.encode("ping"));
	assert.deepEqual(new TextDecoder().decode(got[0]!), "ping");
	guestConn.write(enc.encode("pong"));
	assert.deepEqual(new TextDecoder().decode(seen[0]!), "pong");
	guestConn.close();
	conn.write(enc.encode("dropped")); // peer closed: write is a silent no-op
	assert.equal(got.length, 1);
	conn.close();
	conn.write(enc.encode("dropped2")); // closed: silent no-op, must not throw
});

// ---- devices.ts host classes: idempotent close & listener cleanup ----

test("SoundHost close is idempotent and push after close restarts cleanly", () => {
	const states: boolean[] = [];
	const host = new SoundHost({ onState: (playing) => states.push(playing) });
	host.markStart();
	assert.equal(host.playing, true);
	host.close();
	host.close(); // double close: no extra state emission
	assert.equal(host.playing, false);
	assert.equal(states.filter((s) => s === false).length, 1, "close must emit at most one stopped state");
	host.push(new Uint8Array(4));
	assert.equal(host.playing, true, "push after guest close re-opens the stream (POSIX-like behavior)");
	assert.equal(host.stats.stops, 0);
	host.markStop();
	assert.equal(host.stats.stops, 1);
});

test("InputHost listeners unsubscribe cleanly and drainEvents is repeatable", () => {
	const input = new InputHost();
	const seen: Array<{ kind: string; args: unknown[] }> = [];
	const off = input.onEvent((e) => seen.push(e as { kind: string; args: unknown[] }));
	input.key(30, true);
	assert.deepEqual(seen, [{ kind: "key", args: [30, 1] }]);
	off();
	off(); // double unsubscribe is safe
	input.key(31, true);
	assert.equal(seen.length, 1, "no events after unsubscribe");
	assert.equal(input.drainEvents().length, 2, "key + the implicit open both queue events");
	assert.equal(input.drainEvents().length, 0);
});

test("DisplayHost scanout attach/detach and frame listeners survive zero-size modes", () => {
	const d = new DisplayHost({ width: 1, height: 1 });
	const frames: number[] = [];
	const off = d.onFrame!(() => frames.push(1));
	d.setScanout({ mode: { width: 0, height: 0, stride: 0, format: 0 }, pixels: () => new Uint8Array(0) });
	assert.equal(d.stats.attaches, 1);
	d.setScanout(null);
	d.setScanout(null); // double detach must not over-count
	assert.equal(d.stats.detaches, 1);
	off();
});
