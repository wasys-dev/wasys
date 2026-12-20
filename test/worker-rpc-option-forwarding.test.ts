import assert from "node:assert/strict";
import test from "node:test";

import { createInProcessWorkerTransport, createWorkerKernel, type KernelHandle } from "../src/node.ts";

// Minimal KernelHandle mock: just what the in-process transport's boot path touches.
function mockKernel() {
	const unsub = () => {};
	return {
		cmdline: "console=hvc0",
		distro: { name: "alpine", arch: "x86_64" },
		memoryMiB: 256,
		memory64: false,
		exited: new Promise<{ code: number; kind: "stopped" }>(() => {}),
		onOutput: () => unsub,
		display: undefined,
		mount: async () => ({}),
		addCommand: async () => ({}),
	} as unknown as KernelHandle;
}

type BootResult = {
	forwarded: Record<string, unknown>;
	reply: { ok: boolean; error?: string; result?: unknown };
};

// Route through the real createWorkerKernel path so sanitizeWorkerBootOptions runs,
// and stop() the WorkerKernel afterwards so all listeners are cleaned up.
async function bootViaTransport(opts: Record<string, unknown>): Promise<BootResult> {
	let forwarded!: Record<string, unknown>;
	const transport = createInProcessWorkerTransport(async (innerOpts) => {
		forwarded = innerOpts as Record<string, unknown>;
		return mockKernel();
	});
	const reply = await new Promise<{ ok: boolean; error?: string; result?: unknown }>((resolve) => {
		transport.onMessage(function first(msg) {
			if (msg.type === "reply") resolve(msg);
		});
		void createWorkerKernel(transport, opts as never);
	});
	return { forwarded, reply };
}

test("worker RPC boot forwards serializable options and strips host-side callbacks", async () => {
	const opts = {
		cmdline: "console=hvc0 quiet",
		memoryMiB: 512,
		memory64: true,
		cpus: 2,
		onOutput: () => {},
		log: () => {},
		mounts: { "/x": { "a.txt": "a" } },
		commands: { hello: () => {} },
	};
	const { forwarded, reply } = await bootViaTransport(opts);
	assert.equal(reply.ok, true);
	assert.equal(forwarded.cmdline, "console=hvc0 quiet");
	assert.equal(forwarded.memoryMiB, 512);
	assert.equal(forwarded.memory64, true);
	assert.equal(forwarded.cpus, 2);
	assert.notEqual(forwarded.onOutput, undefined, "the transport substitutes its own onOutput bridge");
	assert.notEqual(forwarded.onOutput, opts.onOutput, "the user's onOutput must not cross the worker RPC");
	assert.equal(forwarded.log, undefined);
	assert.equal(forwarded.mounts, undefined, "mounts are handled at boot on the host side");
	assert.equal(forwarded.commands, undefined);
});

test("worker RPC boot coerces a sound options object to true and serializes oci (strips fetch/onProgress)", async () => {
	const { forwarded, reply } = await bootViaTransport({
		sound: { latencyMs: 20 },
		oci: { reference: "alpine:3.21", arch: "arm64", fetch: (async () => new Response()) as never, onProgress: () => {} },
	});
	assert.equal(reply.ok, true);
	assert.equal(forwarded.sound, true, "a sound options object must be coerced to true across the RPC");
	const oci = forwarded.oci as Record<string, unknown> | undefined;
	assert.equal(oci?.reference, "alpine:3.21");
	assert.equal(oci?.arch, "arm64");
	assert.equal(oci?.fetch, undefined, "non-serializable fetch must be stripped from oci");
	assert.equal(oci?.onProgress, undefined);
});

test("worker RPC boot reports the booted kernel's identity in the reply result", async () => {
	const { reply } = await bootViaTransport({ cmdline: "console=hvc0" });
	assert.ok(reply.ok);
	const result = reply.result as { cmdline: string; distro: { name: string }; memoryMiB: number; memory64: boolean };
	assert.equal(result.cmdline, "console=hvc0");
	assert.equal(result.distro.name, "alpine");
	assert.equal(result.memoryMiB, 256);
	assert.equal(result.memory64, false);
});

test("worker RPC boot surfaces a factory throw as an ok:false reply", async () => {
	const reply = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
		const transport = createInProcessWorkerTransport(async () => {
			throw new Error("boom in boot");
		});
		transport.onMessage((msg) => {
			if (msg.type === "reply") resolve(msg);
		});
		transport.postMessage({ id: 2, op: "boot", opts: {} });
	});
	assert.equal(reply.ok, false);
	assert.ok(String(reply.error).includes("boom in boot"));
});
