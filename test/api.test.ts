import test from "node:test";
import assert from "node:assert/strict";
import {
	BootError,
	DisplayHost,
	InputHost,
	MemFs,
	checkSupport,
	createCodeArenaBridge,
	createInProcessWorkerTransport,
	createKernel,
	createWorkerKernel,
	directBackend,
	wispBackend,
} from "../dist/node.js";

test("checkSupport reports Wasm capabilities on Node", () => {
	const report = checkSupport();
	assert.equal(report.wasm, true);
	assert.equal(report.sharedArrayBuffer, true);
	assert.equal(report.simd, true);
	assert.equal(report.tailCall, true);
	assert.equal(report.memory64, true);
});

test("createKernel configures display, evdev, sound, net, and codeArena", async () => {
	let receivedBytes = 0;
	const vm = await createKernel({
		memoryMiB: 128,
		display: { width: 800, height: 600 },
		sound: true,
		net: directBackend(),
		codeArena: { enabled: true, cacheKey: "test-arena" },
		onOutput: (b) => {
			receivedBytes += b.byteLength;
		},
	});

	assert.equal(vm.memoryMiB, 128);
	assert.equal(vm.memory64, true);
	assert.deepEqual(vm.display?.mode, { width: 800, height: 600, format: "xrgb8888" });

	vm.evdev?.key(30, true);
	vm.write("hello wasys\n");
	assert.ok(receivedBytes >= 12);

	const frame = vm.frame();
	assert.ok(frame);
	assert.equal(frame.width, 800);
	assert.equal(frame.height, 600);

	vm.updateDisplaySize({ width: 1024, height: 768 });
	assert.equal(vm.display?.mode?.width, 1024);

	const stats = vm.stats();
	assert.equal(stats.cpus, 1);
	assert.ok(stats.uptimeMs >= 0);

	const exitRes = await vm.stop();
	assert.equal(exitRes.kind, "stopped");
	assert.equal(exitRes.code, 0);

	const wisp = wispBackend({ servers: ["wss://wisp.example"] });
	assert.equal(wisp.kind, "wisp");
	const arena = createCodeArenaBridge(true);
	assert.equal(arena.enabled, true);
});

test("BootError captures stage and message", () => {
	const err = new BootError("compile", "invalid module");
	assert.equal(err.stage, "compile");
	assert.equal(err.name, "BootError");
});

test("DisplayHost and InputHost support frame streaming and event draining", () => {
	const display = new DisplayHost({ width: 2, height: 2 });
	const frames: number[] = [];
	const unsubFrame = display.onFrame((f) => frames.push(f.data[0]));
	display.pushFrame({ width: 2, height: 2, data: new Uint8ClampedArray(16).fill(42) });
	assert.deepEqual(frames, [42]);
	assert.equal(display.frame()?.data[0], 42);
	unsubFrame();

	const input = new InputHost();
	const seen: string[] = [];
	const unsubEv = input.onEvent((ev) => seen.push(ev.kind));
	input.key(30, true);
	input.mouseMove(5, -3);
	unsubEv();
	assert.deepEqual(seen, ["key", "mouseMove"]);
	assert.equal(input.state.keyboardOpen, true);
	assert.equal(input.state.mouseOpen, true);
	const drained = input.drainEvents();
	assert.equal(drained.length, 2);
	assert.equal(input.drainEvents().length, 0);
});

test("WorkerKernel forwards display frames, evdev events, and MemFs mounts", async () => {
	let innerKernel: Awaited<ReturnType<typeof createKernel>> | undefined;
	const transport = createInProcessWorkerTransport(async (opts) => {
		innerKernel = await createKernel(opts);
		return innerKernel;
	});

	const modes: Array<{ width: number; height: number } | null> = [];
	const wk = await createWorkerKernel(transport, {
		display: { width: 4, height: 4 },
		onDisplay: (m) => modes.push(m ? { width: m.width, height: m.height } : null),
	});

	const innerDisplay = innerKernel?.display as DisplayHost;
	const receivedFrames: number[] = [];
	const unsub = wk.display?.onFrame((f) => receivedFrames.push(f.data[0]));
	innerDisplay.pushFrame({ width: 4, height: 4, data: new Uint8ClampedArray(64).fill(99) });
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(receivedFrames, [99]);
	assert.equal(wk.frame()?.data[0], 99);
	unsub?.();

	wk.updateDisplaySize({ width: 8, height: 6 });
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(wk.display?.mode?.width, 8);
	assert.equal(innerKernel?.display?.mode?.width, 8);
	assert.ok(modes.some((m) => m?.width === 8 && m?.height === 6));

	wk.evdev?.key(30, true);
	wk.evdev?.mouseMove(12, -4);
	await new Promise((r) => setTimeout(r, 10));
	const innerInput = innerKernel?.evdev as InputHost;
	assert.equal(innerInput.events.length, 2);
	assert.equal(innerInput.events[0].kind, "key");
	assert.equal(innerInput.events[1].kind, "mouseMove");

	const memfs = new MemFs({ "/hello.txt": new TextEncoder().encode("worker-mount") });
	await wk.mount("/mnt/work", memfs);
	const readRes = await wk.dispatchFs({ op: "read", path: "/mnt/work/hello.txt" });
	assert.equal(readRes.ok, true);
	assert.equal(new TextDecoder().decode(readRes.data), "worker-mount");
	await wk.umount("/mnt/work");
	await wk.stop();
});

test("WorkerKernel replays initial opts.mounts and syncs gpu/vk/sound stats", async () => {
	const transport = createInProcessWorkerTransport((opts) => createKernel(opts));
	const initialFs = new MemFs({ "/boot.txt": new TextEncoder().encode("initial-mount") });
	const wk = await createWorkerKernel(transport, {
		mounts: { "/init": initialFs },
		gpu: true,
		vk: true,
		sound: true,
	});
	const readRes = await wk.dispatchFs({ op: "read", path: "/init/boot.txt" });
	assert.equal(readRes.ok, true);
	assert.equal(new TextDecoder().decode(readRes.data), "initial-mount");
	assert.equal(wk.gpu?.stats().framesRendered, 0);
	assert.equal(wk.vk?.stats().commandsSubmitted, 0);
	assert.equal(wk.sound?.state.rate, 48000);
	assert.deepEqual(wk.vsock?.stats(), {
		activeConnections: 0,
		totalConnections: 0,
		bytesTx: 0,
		bytesRx: 0,
		open: 0,
		accepted: 0,
		connected: 0,
		refused: 0,
		resets: 0,
		bytesIn: 0,
		bytesOut: 0,
	});
	await wk.refreshStats();
	assert.equal(wk.sound?.state.channels, 2);
	await wk.stop();
});

test("WorkerKernel forwards arbitrary HostFs mounts (not only MemFs)", async () => {
	const backing = new MemFs({ "/custom.txt": new TextEncoder().encode("custom-hostfs") });
	const customFs = {
		readFile: (p: string) => backing.readFile(p),
		writeFile: (p: string, d: Uint8Array) => backing.writeFile(p, d),
		mkdir: (p: string) => backing.mkdir(p),
		readdir: (p: string) => backing.readdir(p),
		stat: (p: string) => backing.stat(p),
		unlink: (p: string) => backing.unlink(p),
		rename: (a: string, b: string) => backing.rename(a, b),
	};
	const transport = createInProcessWorkerTransport((opts) => createKernel(opts));
	const wk = await createWorkerKernel(transport);
	await wk.mount("/custom", customFs);
	const res = await wk.dispatchFs({ op: "read", path: "/custom/custom.txt" });
	assert.equal(res.ok, true);
	assert.equal(new TextDecoder().decode(res.data), "custom-hostfs");
	await wk.stop();
});
