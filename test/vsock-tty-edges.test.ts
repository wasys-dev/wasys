import assert from "node:assert/strict";
import test from "node:test";

import { TTY_PORT, VsockError, VsockHost, spawnPty, execSubprocess } from "../src/core/vsock.ts";

// ---- connection close idempotency & listener teardown ----

test("endpoint close is idempotent: closed resolves once, close listeners fire once", async () => {
	const host = new VsockHost();
	let guestSeen: { closeCount: number; reasons: string[] } | undefined;
	host.listen(7, (conn) => {
		let closeCount = 0;
		conn.onClose(() => closeCount++);
		void conn.closed.then((reason) => {
			guestSeen = { closeCount, reasons: [reason] };
		});
	});
	const client = await host.connect(7);
	let clientCloseFires = 0;
	client.onClose(() => clientCloseFires++);
	client.close();
	client.close();
	client.close();
	assert.equal(clientCloseFires, 1, "close listeners fire exactly once");
	await client.closed;
	await new Promise((r) => setImmediate(r));
	assert.equal(guestSeen!.closeCount, 1, "peer close listeners fire exactly once");
	assert.equal((await client.closed), "closed");
});

test("listener close is idempotent, unblocks accept with null, and frees the port", async () => {
	const host = new VsockHost();
	const listener = host.listen(9);
	const acceptPromise = listener.accept();
	listener.close();
	listener.close();
	assert.equal(await acceptPromise, null);
	assert.equal(await listener.accept(), null);
	// The port must be reusable after close.
	const again = host.listen(9);
	again.close();
});

test("connect without a listener raises VsockError ECONNREFUSED (not a plain Error)", async () => {
	const host = new VsockHost();
	await assert.rejects(
		() => host.connect(1234),
		(err: unknown) => err instanceof VsockError && (err as VsockError).code === "ECONNREFUSED",
	);
});

test("acceptFromGuest after markClosed raises ECONNABORTED", async () => {
	const host = new VsockHost();
	host.listen(5);
	host.markClosed();
	await assert.rejects(
		() => host.acceptFromGuest(5),
		(err: unknown) => err instanceof VsockError && (err as VsockError).code === "ECONNABORTED",
	);
	await assert.rejects(() => host.connect(5), (err: unknown) => err instanceof VsockError && (err as VsockError).code === "ECONNABORTED");
});

test("queued connections handed to a listener are closed by markClosed", async () => {
	const host = new VsockHost();
	const listener = host.listen(11);
	// A guest-side connect queues a connection for accept().
	const pending = host.acceptFromGuest(11);
	host.markClosed();
	await pending;
	// accept() resolves null after the device died.
	assert.equal(await listener.accept(), null);
});

// ---- spawnPty / execSubprocess lifecycle ----

test("spawnPty's exited resolves 0 when the connection closes", async () => {
	const host = new VsockHost();
	host.listen(TTY_PORT, () => {});
	const pty = await spawnPty(host);
	pty.kill();
	const code = await Promise.race([
		pty.exited,
		new Promise<never>((_, rej) => setTimeout(() => rej(new Error("exited never resolved")), 500)),
	]);
	assert.equal(code, 0);
});

test("execSubprocess closeStdin ends the session and resolves exited", async () => {
	const host = new VsockHost();
	host.listen(TTY_PORT, () => {});
	const sub = await execSubprocess(host);
	sub.closeStdin();
	const code = await Promise.race([
		sub.exited,
		new Promise<never>((_, rej) => setTimeout(() => rej(new Error("exited never resolved")), 500)),
	]);
	assert.equal(code, 0);
});

test("onData unsubscribe stops delivery; buffered chunks flush to the first subscriber", async () => {
	const host = new VsockHost();
	let deliverToGuest: ((data: Uint8Array) => void) | undefined;
	host.listen(1238, (conn) => {
		deliverToGuest = (d) => conn.write(d);
	});
	const client = await host.connect(1238);
	const got: number[] = [];
	const off = client.onData((d) => got.push(d.byteLength));
	deliverToGuest!(new Uint8Array(3));
	assert.deepEqual(got, [3]);
	off();
	deliverToGuest!(new Uint8Array(5));
	assert.deepEqual(got, [3], "no delivery after unsubscribe");
});
