import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCodeArenaBridge, DisplayHost, GpuHost, VkHost } from "../src/core/devices.ts";
import { createKernelOn, MountManager } from "../src/core/kernel.ts";
import { bootWithRuntime, type KernelRuntimeModule } from "../src/core/runtime-adapter.ts";
import { VA_PORT } from "../src/core/vsock.ts";

describe("D2: vm.va, vm.gpu, and vm.vk contracts", () => {
	it("wires VaHost on VA_PORT=1024 with idle status, stats, and clean shutdown", async () => {
		const vm = await createKernelOn({ name: "node" }, { va: true, vsock: true });
		assert.ok(vm.va, "vm.va should be initialized when opts.va is true");
		assert.equal(VA_PORT, 1024);
		assert.equal(vm.va.status.state, "idle");
		assert.equal(typeof vm.va.stats, "object");
		assert.deepEqual(vm.va.stats.contexts, []);
		assert.equal(vm.va.stats.decoders, 0);
		await vm.stop();
		// VaHost.shutdown() is safe/idempotent after stop.
		vm.va.shutdown();
	});

	it("forwards virtio-gpu onFlush, onContextLost, and onContextRenewed into GpuHost and DisplayHost", async () => {
		const gpu = new GpuHost({ backend: "webgpu", virgl: true });
		const display = new DisplayHost({ width: 4, height: 2 });
		let capturedGpuOpts: {
			onFlush?: (ev: { width: number; height: number; pixels: Uint8Array }) => void;
			onContextLost?: (err?: string) => void;
			onContextRenewed?: () => void;
		} | undefined;
		const mockRuntime: KernelRuntimeModule = {
			gpuDevice(opts) {
				capturedGpuOpts = opts as typeof capturedGpuOpts;
				return { name: "mock-gpu" };
			},
			async bootMachine() {
				return {
					memory: new WebAssembly.Memory({ initial: 1 }),
					bootConsole: new ReadableStream(),
					closed: Promise.resolve(),
					close() {},
				};
			},
		};
		const handle = await bootWithRuntime(
			mockRuntime,
			{ gpu: { backend: "webgpu", virgl: true }, display: { width: 4, height: 2 } },
			new MountManager(),
			createCodeArenaBridge(false),
			() => {},
			() => {},
			{ gpu, display },
		);
		assert.ok(capturedGpuOpts?.onFlush);
		const pixels = new Uint8Array(4 * 2 * 4).fill(0x7f);
		capturedGpuOpts!.onFlush!({ width: 4, height: 2, pixels });
		assert.equal(gpu.stats().framesRendered, 1);
		assert.equal(display.frame()?.width, 4);
		assert.equal(display.frame()?.height, 2);

		capturedGpuOpts!.onContextLost?.("device lost");
		assert.deepEqual(gpu.rendererStats(), {
			contextLost: true,
			losses: 1,
			renewals: 0,
			lastError: "device lost",
		});
		capturedGpuOpts!.onContextRenewed?.();
		assert.deepEqual(gpu.rendererStats(), {
			contextLost: false,
			losses: 1,
			renewals: 1,
			lastError: "device lost",
		});
		handle.close();
	});

	it("tracks VkHost stream lifecycle and device loss cleanly", () => {
		const vk = new VkHost({ naga: true });
		vk.openStream();
		vk.openStream();
		vk.submitCommandBuffer();
		assert.equal(vk.stats().commandsSubmitted, 1);
		assert.deepEqual(vk.rendererStats(), { connections: 2, opened: 2, losses: 0 });
		vk.closeStream();
		assert.deepEqual(vk.rendererStats(), { connections: 1, opened: 2, losses: 0 });
		vk.deviceLost();
		assert.deepEqual(vk.rendererStats(), { connections: 0, opened: 2, losses: 1 });
	});
});
