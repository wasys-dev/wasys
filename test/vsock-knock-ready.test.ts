import assert from "node:assert/strict";
import { test } from "node:test";

import { KernelInstance } from "../src/core/kernel.ts";
import { nodePlatform } from "../src/node/platform.ts";
import { TTY_PORT, VsockHost } from "../src/core/vsock.ts";

test("VsockHost.onKnock / notifyKnock subscribes, fires, unsubscribes, and clears on close", () => {
	const vsock = new VsockHost();
	let calls = 0;
	let otherCalls = 0;
	const off = vsock.onKnock(TTY_PORT, () => { calls++; });
	vsock.onKnock(1234, () => { otherCalls++; });

	vsock.notifyKnock(TTY_PORT);
	assert.equal(calls, 1);
	assert.equal(otherCalls, 0);

	off();
	vsock.notifyKnock(TTY_PORT);
	assert.equal(calls, 1);

	vsock.markClosed();
	vsock.notifyKnock(1234);
	assert.equal(otherCalls, 0);
});

test("KernelInstance.emitOutput fires vsock knock on WASYS_BASE_READY across chunk boundaries (once)", async () => {
	const vm = new KernelInstance({ vsock: true, log: () => {} }, nodePlatform(new URL(import.meta.url)));
	const vsock = (vm as unknown as { vsock: VsockHost }).vsock;
	let knocks = 0;
	vsock.onKnock(TTY_PORT, () => { knocks++; });

	const enc = new TextEncoder();
	vm.emitOutput(enc.encode("booting kernel...\nWASYS_BASE_"));
	assert.equal(knocks, 0);

	vm.emitOutput(enc.encode(`READY\n${"x".repeat(128)}\n`));
	assert.equal(knocks, 1);

	// Subsequent marker occurrences must not re-fire.
	vm.emitOutput(enc.encode("WASYS_BASE_READY\n"));
	assert.equal(knocks, 1);

	await vm.stop();
});

test("vm.exec wakes immediately on WASYS_BASE_READY instead of sleeping 100ms RETRY_MS", async () => {
	const vm = new KernelInstance({ vsock: true, log: () => {} }, nodePlatform(new URL(import.meta.url)));
	const vsock = (vm as unknown as { vsock: VsockHost }).vsock;
	vm.attachRuntime({
		machine: {
			memory: new WebAssembly.Memory({ initial: 1 }),
			bootConsole: new ReadableStream(),
			closed: vm.exited.then(() => {}),
			close() { vm.finishWithExit({ kind: "stopped", code: 0 }); },
		},
		hasVsock: true,
		write() {},
		resize() {},
		close() { this.machine.close(); },
	});

	let accepted = false;
	const t0 = performance.now();
	// Simulate guest binding TTY_PORT and emitting WASYS_BASE_READY after 10ms.
	setTimeout(() => {
		const stop = vsock.listen(TTY_PORT, (conn) => {
			accepted = true;
			// Immediately close after accept so exec fails fast once connected.
			conn.close();
			stop();
		});
		vm.emitOutput(new TextEncoder().encode("WASYS_BASE_READY\n"));
	}, 10);

	await assert.rejects(() => vm.exec("/bin/echo", ["hi"], { timeout: 2000 }));
	const elapsed = performance.now() - t0;
	assert.equal(accepted, true);
	// Without onKnock, unkernel/js/core/tty.ts sleeps 100ms (RETRY_MS) after initial ECONNREFUSED.
	assert.ok(elapsed < 80, `expected wake via onKnock well under 100ms RETRY_MS, got ${elapsed.toFixed(1)}ms`);

	await vm.stop();
});
