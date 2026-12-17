import assert from "node:assert/strict";
import test from "node:test";

import { TTY_PORT, VsockHost, execSubprocess, spawnPty } from "../src/core/index.ts";
import { createKernel } from "../src/node.ts";

test("VsockHost routes duplex streams and tracks byte/connection stats", async () => {
	const vsock = new VsockHost();
	const receivedOnGuest: Uint8Array[] = [];

	const listener = vsock.listen(4242, (conn) => {
		conn.onData((data) => {
			receivedOnGuest.push(data);
			// Echo back uppercase
			const text = new TextDecoder().decode(data).toUpperCase();
			conn.write(new TextEncoder().encode(text));
		});
	});

	const client = await vsock.connect(4242);
	const receivedOnHost: string[] = [];
	client.onData((d) => receivedOnHost.push(new TextDecoder().decode(d)));

	client.write(new TextEncoder().encode("hello vsock"));
	assert.equal(receivedOnGuest.length, 1);
	assert.deepEqual(receivedOnHost, ["HELLO VSOCK"]);
	assert.equal(vsock.stats().activeConnections, 1);

	client.close();
	listener.close();
	assert.equal(vsock.stats().activeConnections, 0);
	assert.equal(vsock.stats().totalConnections, 1);
});

test("spawnPty and execSubprocess bridge TTY_PORT over VsockHost", async () => {
	const vsock = new VsockHost();
	const listener = vsock.listen(TTY_PORT, (guestConn) => {
		guestConn.onData((d) => guestConn.write(d));
	});

	const pty = await spawnPty(vsock, "/bin/sh");
	const chunks: string[] = [];
	pty.onData((d) => chunks.push(new TextDecoder().decode(d)));
	pty.write("uname -a\n");
	assert.deepEqual(chunks, ["uname -a\n"]);
	pty.kill();
	assert.equal(await pty.exited, 0);

	const sub = await execSubprocess(vsock, "/bin/echo", ["ok"]);
	const subOut: string[] = [];
	sub.onStdout((d) => subOut.push(new TextDecoder().decode(d)));
	sub.write("ping");
	assert.deepEqual(subOut, ["ping"]);
	sub.closeStdin();
	assert.equal(await sub.exited, 0);
	listener.close();
});

test("createKernel initializes gpu, vk, and vsock hosts cleanly", async () => {
	const vm = await createKernel({
		gpu: { backend: "webgpu", virgl: true },
		vk: { naga: true },
		vsock: true,
	});
	assert.deepEqual(vm.gpu?.stats(), {
		enabled: true,
		backend: "webgpu",
		virgl: true,
		framesRendered: 0,
	});
	assert.deepEqual(vm.vk?.stats(), {
		enabled: true,
		naga: true,
		commandsSubmitted: 0,
	});
	await vm.stop();
});
