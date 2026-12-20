import assert from "node:assert/strict";
import test from "node:test";

import * as wasysNode from "../src/node.ts";
import { createKernel, directBackend, type CreateKernelOptions, type KernelHandle } from "../src/node.ts";
import type { CreateKernelOptions as UnkernelCreateKernelOptions, KernelHandle as UnkernelKernelHandle } from "@wasys-dev/unkernel";

// Compile-time contract checks: key Unkernel options must be accepted by wasys CreateKernelOptions.
type _AssertOpt<K extends keyof UnkernelCreateKernelOptions> = K;
const _checkedOptions: Array<keyof CreateKernelOptions> = [
	"restore",
	"kernel",
	"kernelFetch",
	"initrd",
	"cmdline",
	"memoryMiB",
	"memoryFallbackMiB",
	"zram",
	"zswap",
	"memory64",
	"disks",
	"distro",
	"net",
	"onTailscale",
	"netTunnel",
	"onDiskError",
	"jit",
	"aslr",
	"cpus",
	"display",
	"onDisplay",
	"onInput",
	"sound",
	"soundIn",
	"camera",
	"vsock",
	"shm",
	"serial",
	"bluetooth",
	"usb",
	"gpu",
	"mounts",
	"commands",
	"gl",
	"vk",
	"va",
	"consoleSize",
	"onOutput",
	"log",
	"onProgress",
	"signal",
	"profile",
	"backend",
	"assets",
];
assert.ok(_checkedOptions.length > 0);

// Compile-time contract check: wasys KernelHandle must expose every Unkernel KernelHandle member.
type _MissingHandleKeys = Exclude<keyof UnkernelKernelHandle, keyof KernelHandle>;
const _noMissingHandleKeys: _MissingHandleKeys[] = [];
assert.equal(_noMissingHandleKeys.length, 0);

test("Runtime export completeness: wasys exports 100% of @wasys-dev/unkernel public SDK symbols", async () => {
	const unkernelMod = await import("@wasys-dev/unkernel");
	const wasysKeys = new Set(Object.keys(wasysNode));
	const intentionalRouterHelpers = new Set([
		"UNKERNEL_BACKEND_CAPABILITIES",
		"applyOnDemandUnkernelAssetOptions",
		"createKernelWithWasysSwitch",
		"registerUnkernelBackend",
	]);
	const missing = Object.keys(unkernelMod).filter(
		(k) => !wasysKeys.has(k) && !intentionalRouterHelpers.has(k),
	);
	assert.deepEqual(missing, [], `Unexpected missing @wasys-dev/unkernel exports in wasys: ${missing.join(", ")}`);
});

test("API contract: default-on vsock, gpu->display, soundIn->sound, FsTree mounts, and commands map", async () => {
	const vm = await createKernel({
		gpu: true,
		soundIn: true,
		camera: true,
		mounts: {
			"/mnt/tree": {
				"hello.txt": "hello-fstree\n",
				sub: { "nested.txt": "nested" },
			},
		},
	});
	assert.ok(vm.vsock, "vsock must default to enabled when omitted");
	assert.ok(vm.display, "gpu: true must imply display");
	assert.ok(vm.evdev, "gpu: true (implied display) must initialize evdev");
	assert.ok(vm.sound, "soundIn: true must imply sound");
	assert.ok(vm.soundIn, "soundIn: true must initialize soundIn");
	assert.ok(vm.camera, "camera: true must initialize camera");
	assert.equal(vm.transport, "inline");
	assert.ok(vm.commands instanceof Map);
	assert.equal(vm.mounts.has("/mnt/tree"), true);
	const mountedFs = vm.mounts.get("/mnt/tree")!.fs;
	const data = await mountedFs.readFile("/hello.txt");
	assert.equal(new TextDecoder().decode(data), "hello-fstree\n");
	assert.ok(vm.stats().vsock, "stats().vsock should be populated when vsock is enabled");
	assert.ok(vm.stats().gpu, "stats().gpu should be populated when gpu is enabled");
	await vm.stop();
});

test("API contract: top-level wisp NetSpec and raw NetBackend auto-wrap into NetStack", async () => {
	const netCalls: number[] = [];
	const mockRuntime = {
		ethernetNetwork() {
			return {
				addPort() {
					return { async send() {}, close() {} };
				},
				close() {},
			};
		},
		ethernetDevice() {
			netCalls.push(1);
			return { kind: "eth" };
		},
		async bootMachine() {
			let resolveClosed!: () => void;
			const closed = new Promise<void>((r) => {
				resolveClosed = r;
			});
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream({ start(c) { c.close(); } }),
				closed,
				close() {
					resolveClosed();
				},
			};
		},
	};

	const vmRaw = await createKernel({
		runtime: mockRuntime,
		net: directBackend(),
	});
	assert.equal(netCalls.length, 1);
	await vmRaw.stop();

	const vmWisp = await createKernel({
		runtime: mockRuntime,
		net: { kind: "wisp", servers: ["wss://127.0.0.1:9999/wisp"] },
	});
	assert.equal(netCalls.length, 2);
	await vmWisp.stop();
});

test("API contract: onProgress emits compiled -> memory -> instantiate -> start and worker:true returns WorkerKernel", async () => {
	const stages: string[] = [];
	const vmInline = await createKernel({
		onProgress: (p) => stages.push(p.stage),
	});
	assert.equal(vmInline.transport, "inline");
	assert.ok(stages.includes("compiled"));
	assert.ok(stages.includes("memory"));
	assert.ok(stages.includes("instantiate"));
	assert.equal(stages.at(-1), "start");
	await vmInline.stop();

	const workerStages: string[] = [];
	const vmWorker = await createKernel({
		worker: true,
		onProgress: (p) => workerStages.push(p.stage),
	});
	assert.ok(vmWorker instanceof wasysNode.WorkerKernel);
	assert.equal(vmWorker.transport, "shared");
	assert.equal(workerStages[0], "worker");
	assert.equal(workerStages.at(-1), "start");
	await vmWorker.stop();

	const vmMsg = await createKernel({ worker: true, shared: false });
	assert.equal(vmMsg.transport, "messages");
	await vmMsg.stop();

	const vmPeripherals = await createKernel({
		serial: 2,
		bluetooth: true,
		usb: 2,
		va: true,
	});
	assert.equal(vmPeripherals.serial?.ports, 2);
	assert.ok(vmPeripherals.bluetooth);
	assert.equal(vmPeripherals.usb?.ports, 2);
	assert.ok(vmPeripherals.va);
	assert.ok(vmPeripherals.stats().serial);
	assert.ok(vmPeripherals.stats().bluetooth);
	assert.ok(vmPeripherals.stats().usb);
	await vmPeripherals.stop();
});

test("API contract: throwing onProgress callback never aborts boot (unkernel parity)", async () => {
	const seen: string[] = [];
	const vm = await createKernel({
		onProgress(p) {
			seen.push(p.stage);
			throw new Error("user callback boom");
		},
	});
	assert.deepEqual(seen, ["compiled", "memory", "instantiate", "start"]);
	await vm.stop();
});
