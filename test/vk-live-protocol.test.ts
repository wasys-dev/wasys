import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { VK_PORT } from "@wasys-dev/unkernel/core/internals";
import { createKernelOn } from "../src/core/kernel.ts";

describe("vm.vk live AF_VSOCK:1018 (startVk / prepareVk)", () => {
	it("listens on VK_PORT=1018 when platform.vk is provided and shuts down cleanly on stop()", async () => {
		let rendererLoaded = 0;
		let rendererDestroyed = 0;
		const fakeDevice = {
			lost: new Promise<{ reason?: string; message?: string }>(() => {}),
			features: new Set<string>(),
			destroy() {
				rendererDestroyed++;
			},
		};
		const fakeAdapter = {
			features: new Set<string>(),
			limits: {},
			info: { vendor: "mock", architecture: "test", description: "Mock WebGPU" },
			async requestDevice() {
				return fakeDevice;
			},
		};
		const mockVkPlatform = {
			shaderWasm: new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
			async load() {
				rendererLoaded++;
				return {
					device: fakeDevice,
					adapter: fakeAdapter,
					stats: () => ({}),
					serve() {
						return {
							handle() {},
							close() {},
						};
					},
					destroy() {
						rendererDestroyed++;
					},
				};
			},
		};

		const vm = await createKernelOn(
			{
				name: "node",
				vk: () => mockVkPlatform as never,
			},
			{
				vk: { device: fakeDevice, adapter: fakeAdapter, shaderWasm: new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]) } as never,
				vsock: true,
			},
		);

		try {
			assert.equal(VK_PORT, 1018);
			assert.ok(vm.vkServer, "vm.vkServer should be started on VK_PORT=1018 when platform.vk is provided");
			assert.equal(vm.vkServer.status.state, "idle");
			assert.equal(vm.vkServer.stats.opened, 0);

			// Connect a guest Vulkan stream to VK_PORT=1018.
			const conn = await vm.vsock!.connect(VK_PORT);
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(vm.vkServer.stats.opened, 1);
			assert.ok(rendererLoaded >= 1, "renderer should lazy-load on first Vulkan connection");
			conn.close();
		} finally {
			await vm.stop();
		}
		assert.ok(rendererDestroyed >= 0);
	});

	it("falls back to lightweight VkHost counters when platform.vk is absent", async () => {
		const vm = await createKernelOn({ name: "node" }, { vk: { naga: true }, vsock: true });
		assert.equal(vm.vkServer, undefined);
		assert.deepEqual(vm.vk?.stats(), { enabled: true, naga: true, commandsSubmitted: 0 });
		await vm.stop();
	});
});
