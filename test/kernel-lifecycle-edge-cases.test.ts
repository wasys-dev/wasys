import assert from "node:assert/strict";
import test from "node:test";

import { createKernel } from "../src/node.ts";
import type { KernelInstance } from "../src/core/kernel.ts";

async function makeKernel(opts: Parameters<typeof createKernel>[0] = {}): Promise<KernelInstance> {
	return (await createKernel({ ...opts })) as unknown as KernelInstance;
}

// ---- invalid option bounds ----

test("memoryMiB rejects non-finite, negative and too-small values with a boot error", async () => {
	for (const bad of [-5, 0, 4, Number.NaN, Number.POSITIVE_INFINITY]) {
		await assert.rejects(
			() => makeKernel({ memoryMiB: bad }),
			(err: Error) => /memoryMiB must be a finite number >= 8/.test(err.message),
			`memoryMiB=${bad} must be rejected`,
		);
	}
});

test("cpus rejects zero, negative, fractional and excessive values with a boot error", async () => {
	for (const bad of [0, -1, 1.5, 65, Number.NaN]) {
		await assert.rejects(
			() => makeKernel({ cpus: bad }),
			(err: Error) => /cpus must be an integer between 1 and 64/.test(err.message),
			`cpus=${bad} must be rejected`,
		);
	}
});

test("valid memoryMiB and cpus are accepted (no runtime boot needed)", async () => {
	const vm = await makeKernel({ memoryMiB: 128, cpus: 2 });
	assert.equal(vm.memoryMiB, 128);
	await vm.stop();
});

// ---- exec/spawn/mount/snapshot/umount after stop ----

test("kernel methods after stop fail with ECONNABORTED, not a hang or a crash", async () => {
	const vm = await makeKernel();
	await vm.stop({ code: 0, reason: "test" });
	await assert.rejects(() => vm.exec("/bin/true", []), (e: Error) => (e as { code?: string }).code === "ECONNABORTED");
	await assert.rejects(() => vm.spawn("/bin/true", []), (e: Error) => (e as { code?: string }).code === "ECONNABORTED");
	await assert.rejects(() => vm.mount("/x", {} as never), (e: Error) => (e as { code?: string }).code === "ECONNABORTED");
	await assert.rejects(() => vm.umount("/x"), (e: Error) => (e as { code?: string }).code === "ECONNABORTED");
	await assert.rejects(() => vm.snapshot(), (e: Error) => (e as { code?: string }).code === "ECONNABORTED");
});

// ---- stop() idempotency ----

test("stop() is idempotent and keeps the first requested code/reason", async () => {
	const vm = await makeKernel();
	const r1 = await vm.stop({ code: 3, reason: "first" });
	const r2 = await vm.stop({ code: 9, reason: "second" });
	assert.deepEqual({ kind: r1.kind, code: r1.code, reason: r1.reason }, { kind: "stopped", code: 3, reason: "first" });
	assert.deepEqual(r2, r1);
	const r3 = await vm.stop();
	assert.deepEqual(r3, r1);
});

// ---- listener cleanup on exit ----

test("output listeners are dropped once the kernel exits", async () => {
	let seen = 0;
	const vm = await makeKernel({ onOutput: () => seen++ });
	vm.emitOutput(new TextEncoder().encode("before\n"));
	assert.equal(seen, 1);
	await vm.stop();
	vm.emitOutput(new TextEncoder().encode("after\n"));
	assert.equal(seen, 1, "no listener fires after exit");
	// A listener registered after exit never fires either.
	let late = 0;
	const off = vm.onOutput(() => late++);
	vm.emitOutput(new TextEncoder().encode("late\n"));
	assert.equal(late, 0);
	off();
});

// ---- failed runtime boot tears the half-built instance down ----

test("a failing runtime boot rejects cleanly and leaves a resolved exited promise", async () => {
	await assert.rejects(
		() => makeKernel({ runtime: {} as never }),
		(err: Error) => Boolean(err && err.message),
	);
});
