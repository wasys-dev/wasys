// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createKernel, loadKernelModule } from "../src/node.ts";
import { KernelInstance } from "../src/core/kernel.ts";
import { nodePlatform } from "../src/node/platform.ts";

test("host-only instances reject guest work before a vsock retry loop", { timeout: 2000 }, async () => {
	const vm = new KernelInstance({ vsock: true }, nodePlatform(new URL(import.meta.url)));
	try {
		await assert.rejects(vm.exec("/bin/true"), /requires a running kernel/);
		await assert.rejects(vm.spawn("/bin/sh"), /requires a running kernel/);
	} finally {
		await vm.stop();
	}
});

test("a runtime receives the selected kernel bytes, not a second default download", async () => {
	const bytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
	let checked = false;
	const vm = await createKernel({
		assets: {
			offline: true,
			assets: { "wasys-kernel": bytes },
			manifest: { "wasys-kernel": { sha256: createHash("sha256").update(bytes).digest("hex") } },
		},
		runtime: {
			async bootMachine({ kernelImage }) {
				assert.deepEqual(kernelImage?.bytes, bytes);
				assert.ok(kernelImage?.module instanceof WebAssembly.Module);
				checked = true;
				const { promise, resolve } = Promise.withResolvers<void>();
				return {
					memory: new WebAssembly.Memory({ initial: 1 }),
					bootConsole: new ReadableStream({ start(controller) { controller.close(); } }),
					closed: promise, close: resolve,
				};
			},
		},
	});
	assert.equal(checked, true);
	assert.equal((await vm.stop()).code, 0);
});

test("live boot never substitutes the installed kernel for an opaque module", async () => {
	const bytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
	const module = await loadKernelModule(bytes);
	const rawModule = await WebAssembly.compile(bytes);
	bytes.fill(0);
	const { loadKernelImage } = await import("../src/core/load.ts");
	assert.equal((await loadKernelImage(module)).bytes?.[1], 97);
	await assert.rejects(createKernel({
		kernel: rawModule,
		runtime: { async bootMachine() { throw new Error("Unexpected boot"); } },
	}), /requires kernel bytes/);
});
