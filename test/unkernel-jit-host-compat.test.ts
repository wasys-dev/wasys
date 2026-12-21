import assert from "node:assert/strict";
import test from "node:test";

import {
	JIT_CAP,
	JIT_MIRROR_WORDS,
	codeArenaStatsToJitStats,
	createJitHost,
	createModuleGcTracker,
	emptyJitStats,
	jitBufFromMirror,
	jitFma,
	jitSimd,
	jitStatsFromMirror,
	jitTail,
	jitWideMul,
	probeJitCapabilities,
	sumJitStats,
} from "../src/core/jit-host.ts";
import { BootError, createKernel, type JitStats } from "../src/node.ts";
import { createKernelOn } from "../src/core/kernel.ts";
import type { KernelRuntimeModule } from "../src/core/runtime-adapter.ts";

// Minimal valid Wasm module importing env.memory and exporting f(i32) -> i32 returning arg0 + 41.
const ADD41_WASM = new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	0x01, 0x06, 0x01, 0x60, 0x01, 0x7f, 0x01, 0x7f,
	0x02, 0x0f, 0x01, 0x03, 0x65, 0x6e, 0x76, 0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x01,
	0x03, 0x02, 0x01, 0x00,
	0x07, 0x05, 0x01, 0x01, 0x66, 0x00, 0x00,
	0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x41, 0x29, 0x6a, 0x0b,
]);

test("createJitHost reports capability bits and installs/frees Wasm modules in WebAssembly.Table", () => {
	const memory = new WebAssembly.Memory({ initial: 1 });
	const table = new WebAssembly.Table({ initial: 4, element: "anyfunc" });
	const host = createJitHost({ mem32: true, simd: true, tailCall: true });
	const imp = host.imports(memory, table);

	const caps = imp.kw_host_jit_caps();
	assert.ok((caps & JIT_CAP.AVAILABLE) !== 0);
	assert.ok((caps & JIT_CAP.MEM32) !== 0);
	assert.ok((caps & JIT_CAP.TABLE) !== 0);
	assert.ok((caps & JIT_CAP.SIMD) !== 0);
	assert.ok((caps & JIT_CAP.TAIL_CALL) !== 0);
	assert.equal(host.stats().requested, true);

	new Uint8Array(memory.buffer, 64, ADD41_WASM.byteLength).set(ADD41_WASM);
	const rc = imp.kw_host_jit_compile(64, ADD41_WASM.byteLength, 2, 0);
	assert.equal(rc, 0);
	const fn = table.get(2) as (x: number) => number;
	assert.equal(typeof fn, "function");
	assert.equal(fn(1), 42);

	let s = host.stats();
	assert.equal(s.compiled, 1);
	assert.equal(s.live, 1);
	assert.equal(s.maxLive, 1);
	assert.equal(s.failed, 0);
	assert.ok(s.maxCompileMs >= 0);

	imp.kw_host_jit_free(2);
	assert.equal(table.get(2), null);
	s = host.stats();
	assert.equal(s.live, 0);
	assert.equal(s.freed, 1);
	assert.equal(s.retained >= 0, true);
});

test("createJitHost counts invalid modules as failed and emptyJitStats defaults cleanly", () => {
	const memory = new WebAssembly.Memory({ initial: 1 });
	const table = new WebAssembly.Table({ initial: 2, element: "anyfunc" });
	const host = createJitHost();
	const imp = host.imports(memory, table);

	new Uint8Array(memory.buffer, 0, 4).set([0xde, 0xad, 0xbe, 0xef]);
	assert.equal(imp.kw_host_jit_compile(0, 4, 1, 0), -1);
	assert.equal(host.stats().failed, 1);
	const empty = emptyJitStats(false);
	assert.equal(empty.enabled, false);
	assert.equal(empty.maxCompileMs, 0);
	assert.equal(empty.gcNudges, 0);
	assert.equal(empty.refused, 0);
});

test("Wasm engine capability probes return valid booleans and structured flags", () => {
	const simd = jitSimd();
	const fma = jitFma();
	const tail = jitTail();
	const wideMul = jitWideMul();
	assert.equal(typeof simd, "boolean");
	assert.equal(typeof fma, "boolean");
	assert.equal(typeof tail, "boolean");
	assert.equal(typeof wideMul, "boolean");

	const probed = probeJitCapabilities({ enabled: true });
	assert.equal(probed.available, true);
	assert.equal(probed.table, true);
	assert.equal(probed.simd, simd);
	assert.equal(probed.relaxedFma, simd && fma);
	assert.equal(probed.tailCall, tail);
	assert.equal(probed.wideMul, wideMul);
	assert.ok((probed.caps & JIT_CAP.AVAILABLE) !== 0);
	assert.ok((probed.caps & JIT_CAP.TABLE) !== 0);
	assert.equal((probed.caps & JIT_CAP.SIMD) !== 0, simd);

	const disabled = probeJitCapabilities({ enabled: false });
	assert.equal(disabled.available, false);
	assert.equal(disabled.caps, 0);
});

test("createModuleGcTracker nudges, doubles after patience, halves on OOM, and refuses at limit", () => {
	let nowMs = 1000;
	const nudges: Array<{ bytes: number; detach: boolean }> = [];
	let failAlloc = false;
	const tracker = createModuleGcTracker({
		retainedNudge: 2,
		retainedLimit: 4,
		nudgeBytes: 8 << 20,
		nudgeMax: 64 << 20,
		nudgePatienceMs: 250,
		detachNudges: true,
		now: () => nowMs,
		allocateNudge: (bytes, detach) => {
			if (failAlloc) throw new RangeError("OOM");
			nudges.push({ bytes, detach });
		},
	});

	assert.equal(tracker.beforeCompile(), true);
	assert.equal(nudges.length, 0);

	tracker.noteFreed(2);
	assert.equal(tracker.beforeCompile(), true);
	assert.equal(nudges.length, 1);
	assert.equal(nudges[0]?.bytes, 8 << 20);
	assert.equal(nudges[0]?.detach, true);

	nowMs += 300;
	assert.equal(tracker.beforeCompile(), true);
	assert.equal(nudges.length, 2);
	assert.equal(nudges[1]?.bytes, 16 << 20);

	failAlloc = true;
	assert.equal(tracker.beforeCompile(), true);
	assert.equal(tracker.snapshot().nudgeBytes, 8 << 20);

	failAlloc = false;
	tracker.noteFreed(2);
	assert.equal(tracker.beforeCompile(), false);
	const snap = tracker.snapshot();
	assert.equal(snap.retained, 4);
	assert.equal(snap.maxRetained, 4);
	assert.equal(snap.refused, 1);
});

test("createJitHost mirrors multi-CPU stats, supports cost pinning, and refuses above retainedLimit", () => {
	const memory = new WebAssembly.Memory({ initial: 1 });
	const table = new WebAssembly.Table({ initial: 8, element: "anyfunc" });
	const mirror = new Float64Array(JIT_MIRROR_WORDS);
	const host = createJitHost({
		mirror,
		retainedNudge: 1,
		retainedLimit: 2,
		costPin: 2,
		allocateNudge: () => {},
	});
	const imp = host.imports(memory, table);
	imp.kw_host_jit_caps();

	new Uint8Array(memory.buffer, 128, ADD41_WASM.byteLength).set(ADD41_WASM);
	assert.equal(imp.kw_host_jit_compile(128, ADD41_WASM.byteLength, 1, 0), 2);
	imp.kw_host_jit_free(1);
	assert.equal(imp.kw_host_jit_compile(128, ADD41_WASM.byteLength, 1, 0), 2);
	imp.kw_host_jit_free(1);

	// retained === 2 reaches retainedLimit => refused (-1), failed stays 0.
	assert.equal(imp.kw_host_jit_compile(128, ADD41_WASM.byteLength, 1, 0), -1);
	const st = host.stats();
	assert.equal(st.refused, 1);
	assert.equal(st.failed, 0);
	assert.ok(st.gcNudges >= 1);

	const mirrored = jitStatsFromMirror(mirror);
	assert.equal(mirrored.enabled, true);
	assert.equal(mirrored.requested, true);
	assert.equal(mirrored.compiled, 2);
	assert.equal(mirrored.refused, 1);
	assert.equal(jitBufFromMirror(mirror), 128);

	const summed = sumJitStats(mirrored, [
		{ ...mirrored, compiled: 5, maxCompileMs: 99 },
	]);
	assert.equal(summed.compiled, 7);
	assert.equal(summed.maxCompileMs, 99);
});

test("codeArenaStatsToJitStats projects PersistentCodeCache stats onto JitStats", () => {
	const projected = codeArenaStatsToJitStats(
		{
			hits: 14,
			misses: 6,
			entries: 18,
			evictions: 2,
			totalPublishMs: 12.5,
			totalBytes: 4096,
			maxCompileMs: 3.2,
		},
		{ enabled: true },
	);
	assert.equal(projected.enabled, true);
	assert.equal(projected.requested, true);
	assert.equal(projected.compiled, 18);
	assert.equal(projected.live, 18);
	assert.equal(projected.freed, 2);
	assert.equal(projected.compileMs, 12.5);
	assert.equal(projected.maxCompileMs, 3.2);
	assert.equal(projected.bytes, 4096);
});

test("createKernel exposes vm.jit.stats() and vm.jit.caps() backed by codeArena", async () => {
	const mockRuntime: KernelRuntimeModule = {
		async bootMachine(bootOpts) {
			bootOpts.onWorkerMessage?.("code-arena", {
				type: "code_cache_stats",
				stats: {
					hits: 10,
					misses: 2,
					entries: 12,
					evictions: 1,
					totalPublishMs: 8.5,
					totalBytes: 2048,
				},
			});
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream<Uint8Array>({
					start(c) {
						c.close();
					},
				}),
				closed: Promise.resolve(),
				close() {},
			};
		},
	};

	const vm = await createKernel({
		codeArena: { enabled: true, cacheKey: "compat-test" },
		runtime: mockRuntime,
	});

	assert.ok((vm.jit.caps() & JIT_CAP.AVAILABLE) !== 0);
	const jstats = vm.jit.stats();
	assert.equal(jstats.enabled, true);
	assert.equal(jstats.requested, true);
	assert.equal(jstats.compiled, 12);
	assert.equal(jstats.freed, 1);
	assert.equal(jstats.compileMs, 8.5);
	assert.equal(jstats.bytes, 2048);

	const instStats = vm.stats();
	assert.equal(instStats.jit.blocksCompiled, 12);
	assert.equal(instStats.jit.directHits, 10);
	assert.equal(instStats.jit.indirectMisses, 2);

	const typedTopLevel: JitStats = jstats;
	assert.equal(typedTopLevel.compiled, 12);

	await vm.stop();
});

test("createKernel aligns zram/zswap cmdline flags with Unkernel and rejects enabling both", async () => {
	const vmZram = await createKernel({ zram: true });
	assert.ok(vmZram.cmdline.includes("kw.zram=50%"));
	await vmZram.stop();

	const vmZramSized = await createKernel({ zram: 128 });
	assert.ok(vmZramSized.cmdline.includes("kw.zram=128"));
	await vmZramSized.stop();

	const vmZswap = await createKernel({ zswap: true });
	assert.ok(vmZswap.cmdline.includes("zswap.enabled=1 kw.swapfile=100%"));
	await vmZswap.stop();

	await assert.rejects(
		() => createKernel({ zram: true, zswap: true }),
		(err: unknown) => err instanceof BootError && err.stage === "boot",
	);
});

test("a vsock device without a running guest rejects command and PTY requests immediately", { timeout: 3000 }, async () => {
	const vm = await createKernelOn({ name: "node" }, { vsock: true });
	try {
		await assert.rejects(vm.addCommand("bad/name", () => 0), { code: "EINVAL" });
		await assert.rejects(vm.addCommand("ping", () => 0), { code: "ENODEV" });
		assert.equal(vm.commands.has("ping"), false);
		await vm.removeCommand("ping");
		await assert.rejects(vm.attach("session-1"), BootError);
	} finally {
		await vm.stop();
	}
	await assert.rejects(vm.attach("session-1"), { code: "ECONNABORTED" });
});

test("KernelHandle exposes MIT-aligned input, readFrame, sync, addCommand/removeCommand, profile, and attach", async () => {
	const vm = await createKernel({
		display: { width: 64, height: 48 },
	});
	const frameA = await vm.readFrame();
	const frameB = vm.frame();
	assert.deepEqual(frameA, frameB);
	assert.equal(frameA?.width, 64);
	assert.equal(frameA?.height, 48);
	assert.equal(await vm.sync(), true);

	const writer = vm.input.getWriter();
	await writer.write("echo hello\n");
	writer.releaseLock();

	// Invalid command name is rejected synchronously by checkCommandName.
	await assert.rejects(() => vm.addCommand("bad/name", () => 0));
	// Valid command without vsock reports ENODEV from CommandTable.
	await assert.rejects(() => vm.addCommand("ping", () => "pong"));
	await vm.removeCommand("ping");

	assert.equal(await vm.profile!(), undefined);
	await assert.rejects(() => vm.attach!("session-1"));

	await assert.rejects(() => createKernel({ commands: { "bad name": () => 0 } }));

	const stopped = await vm.stop({ code: 0, reason: "done" });
	assert.equal(stopped.code, 0);
	assert.equal(stopped.reason, "done");
});

test("wasys exports IRQ_SYNC, moduleIsMemory64, bundledBoot, and createTailscaleClient", async () => {
	const mod = await import("../src/node.ts");
	assert.equal(mod.IRQ_SYNC, 4);
	assert.equal(typeof mod.createTailscaleClient, "function");

	// Minimal Wasm module with target_features ("+memory64") and unkernel.cmdline custom sections
	const enc = new TextEncoder();
	const sec = (name: string, payload: Uint8Array) => {
		const nb = enc.encode(name);
		const body = new Uint8Array(1 + nb.length + payload.length);
		body[0] = nb.length;
		body.set(nb, 1);
		body.set(payload, 1 + nb.length);
		return [0x00, body.length, ...body];
	};
	const tfPayload = new Uint8Array([1, 0x2b, 8, ...enc.encode("memory64")]);
	const cmdPayload = enc.encode("console=ttyS0");
	const wasm = new Uint8Array([
		0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
		...sec("target_features", tfPayload),
		...sec("unkernel.cmdline", cmdPayload),
	]);
	const compiled = await WebAssembly.compile(wasm);
	assert.equal(mod.moduleIsMemory64(compiled), true);
	assert.deepEqual(mod.bundledBoot(compiled), {
		initrd: undefined,
		cmdline: "console=ttyS0",
		datadisk: undefined,
	});

	const vmBundled = await createKernel({ kernel: compiled });
	assert.equal(vmBundled.cmdline, "console=ttyS0");
	assert.equal(vmBundled.memory64, true);
	await vmBundled.stop();

	const vmOverride = await createKernel({ kernel: compiled, cmdline: "quiet", memory64: false });
	assert.equal(vmOverride.cmdline, "quiet");
	assert.equal(vmOverride.memory64, false);
	await vmOverride.stop();
});

test("WorkerKernel RPC aligns input, readFrame, sync, profile, and stop(res)", async () => {
	const { createInProcessWorkerTransport, createWorkerKernel } = await import("../src/node.ts");
	const transport = createInProcessWorkerTransport((opts) => createKernel(opts));
	const wk = await createWorkerKernel(transport, { display: { width: 32, height: 24 } });
	assert.equal(await wk.sync(), true);
	assert.equal(await wk.profile(), undefined);
	const wkFrame = await wk.readFrame();
	assert.equal(wkFrame?.width, 32);
	assert.equal(wkFrame?.height, 24);
	const w = wk.input.getWriter();
	await w.write("hi\n");
	w.releaseLock();
	const stopped = await wk.stop({ code: 7, reason: "rpc-done" });
	assert.equal(stopped.code, 7);
	assert.equal(stopped.reason, "rpc-done");
});

test("node and web runtime exports cover Kernel, KernelInstance, JitHost, download, bundled URLs, and web disk helpers", async () => {
	const nodeMod = await import("../src/node.ts");
	const webMod = await import("../src/web.ts");
	assert.equal(typeof nodeMod.Kernel, "function");
	assert.equal(typeof nodeMod.KernelInstance, "function");
	assert.equal(typeof nodeMod.JitHost, "function");
	assert.equal(typeof nodeMod.download, "function");
	assert.ok(nodeMod.bundledKernelUrl instanceof URL);
	const jh = new nodeMod.JitHost({ enabled: false });
	assert.equal(jh.stats().enabled, false);
	const k = new nodeMod.Kernel({ cmdline: "quiet" });
	assert.equal(k.opts.cmdline, "quiet");

	assert.ok(webMod.bundledKernelUrl instanceof URL);
	assert.ok(webMod.bundledGlUrl instanceof URL);
	assert.ok(webMod.bundledGlWasmUrl instanceof URL);
	assert.ok(webMod.bundledVkShaderUrl instanceof URL);
	for (const fn of ["clearMovedDataDisk", "dataDiskInfo", "fenceDataDisk", "importDataDisk", "migrateDataDisk", "resetDataDisk", "DataDiskSpaceError"] as const) {
		assert.equal(typeof webMod[fn], "function");
	}
});

test("parseCliArgs supports Unkernel-aligned flags for jit, vsock, swap, profile, tailscale, and devices", async () => {
	const { parseCliArgs } = await import("../src/cli.ts");
	const parsed = parseCliArgs([
		"--no-jit", "--no-vsock", "--aslr", "--zram", "--zswap",
		"--user", "alice", "--data", "data.img", "--data-template", "tpl.img",
		"--net-mtu", "1400", "--forward", "8080:80", "--input-delay", "50", "--test",
		"--profile=cpu.prof", "--profile-hz", "99", "--profile-insns", "--profile-root", "/sysroot",
		"--tailscale-authkey", "tskey-1", "--tailscale-hostname", "vm1",
		"--tailscale-state", "/tmp/ts", "--tailscale-exit-node", "exit1",
		"--tailscale-accept-routes", "--tailscale-login-server", "https://hs.example",
		"--tailscale-rewrite", "a:b",
		"--serial", "ttyS1", "--bluetooth", "--usb", "1d6b:0002",
		"--camera=640x480", "--list-formats-ext", "--stream-count", "4", "--stream-mmap", "--stream-to", "out.yuyv",
		"--sound-wav", "out.wav", "--sound-in-wav", "in.wav",
		"--shm", "fb:4m", "--wasi", "prog.wasm",
		"--", "uname", "-a",
	]);
	assert.equal(parsed.noJit, true);
	assert.equal(parsed.noVsock, true);
	assert.equal(parsed.aslr, true);
	assert.equal(parsed.zram, true);
	assert.equal(parsed.zswap, true);
	assert.equal(parsed.user, "alice");
	assert.equal(parsed.data, "data.img");
	assert.equal(parsed.dataTemplate, "tpl.img");
	assert.equal(parsed.netMtu, 1400);
	assert.deepEqual(parsed.forwards, ["8080:80"]);
	assert.equal(parsed.inputDelayMs, 50);
	assert.equal(parsed.test, true);
	assert.equal(parsed.profile, "cpu.prof");
	assert.equal(parsed.profileHz, 99);
	assert.equal(parsed.profileInsns, true);
	assert.equal(parsed.profileRoot, "/sysroot");
	assert.equal(parsed.tailscale, true);
	assert.equal(parsed.tailscaleAuthkey, "tskey-1");
	assert.equal(parsed.tailscaleAcceptRoutes, true);
	assert.deepEqual(parsed.tailscaleRewrites, ["a:b"]);
	assert.deepEqual(parsed.serials, ["ttyS1"]);
	assert.equal(parsed.bluetooth, true);
	assert.deepEqual(parsed.usbs, ["1d6b:0002"]);
	assert.equal(parsed.camera, "640x480");
	assert.equal(parsed.sound, true);
	assert.equal(parsed.soundIn, true);
	assert.deepEqual(parsed.shms, ["fb:4m"]);
	assert.deepEqual(parsed.wasis, ["prog.wasm"]);
	assert.deepEqual(parsed.command, ["uname", "-a"]);

	const { buildKernelOptionsFromCli } = await import("../src/cli.ts");
	const kOpts = buildKernelOptionsFromCli(parsed);
	assert.equal(kOpts.jit, false);
	assert.equal(kOpts.vsock, false);
	assert.equal(kOpts.aslr, true);
	assert.equal(kOpts.zram, true);
	assert.equal(kOpts.zswap, true);
	assert.equal(kOpts.sound, true);
	assert.deepEqual(kOpts.bluetooth, {});
	assert.equal(kOpts.camera, true);
	assert.deepEqual(kOpts.serial, {});
	assert.deepEqual(kOpts.usb, {});
	assert.equal(kOpts.shm, true);
	assert.equal(kOpts.wasi, true);
});
