import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	decodeKernelSnapshot,
	encodeKernelSnapshot,
	MemFs,
	SnapshotCommitError,
} from "../src/core/index.ts";
import { createKernel, nodeFs } from "../src/node.ts";
import { ShmError, ShmHost } from "../src/core/shm.ts";
import type { KernelRuntimeModule } from "../src/core/runtime-adapter.ts";

function makeMockRuntime(memory = new WebAssembly.Memory({ initial: 1 })): KernelRuntimeModule {
	return {
		async bootMachine() {
			let resolveClosed!: () => void;
			const closed = new Promise<void>((r) => {
				resolveClosed = r;
			});
			return {
				memory,
				bootConsole: new ReadableStream({
					start(c) {
						c.close();
					},
				}),
				closed,
				close() {
					resolveClosed();
				},
			};
		},
	};
}

test("C1: nodeFs blocks symlink escapes while keeping valid intra-root symlinks", async () => {
	const base = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-c1-"));
	const root = path.join(base, "jail");
	const outside = path.join(base, "outside");
	await fsp.mkdir(root, { recursive: true });
	await fsp.mkdir(outside, { recursive: true });
	await fsp.writeFile(path.join(outside, "secret.txt"), "top-secret");
	await fsp.writeFile(path.join(root, "inside.txt"), "hello");
	// Pre-existing escape symlinks (file, dangling, dir)
	await fsp.symlink(path.join(outside, "secret.txt"), path.join(root, "escape-file"));
	await fsp.symlink(path.join(outside, "new-file.txt"), path.join(root, "escape-dangling"));
	await fsp.symlink(outside, path.join(root, "escape-dir"));

	const fs = nodeFs(root);
	try {
		// Valid intra-root symlink works
		await fs.symlink("inside.txt", "/ok-link");
		assert.equal(await fs.readlink("/ok-link"), "inside.txt");
		assert.equal((await fs.stat("/ok-link")).type, "symlink");
		assert.equal(new TextDecoder().decode(await fs.readFile("/ok-link")), "hello");

		// Creating escaping symlinks fails with EACCES
		await assert.rejects(fs.symlink("../outside/secret.txt", "/bad-rel"), (e: { code?: string }) => e.code === "EACCES");
		await assert.rejects(fs.symlink(path.join(outside, "secret.txt"), "/bad-abs"), (e: { code?: string }) => e.code === "EACCES");

		// Reading/writing/listing through pre-existing escape symlinks fails with EACCES
		await assert.rejects(fs.readFile("/escape-file"), (e: { code?: string }) => e.code === "EACCES");
		await assert.rejects(fs.writeFile("/escape-file", new Uint8Array([1])), (e: { code?: string }) => e.code === "EACCES");
		await assert.rejects(fs.writeFile("/escape-dangling", new Uint8Array([1])), (e: { code?: string }) => e.code === "EACCES");
		await assert.rejects(fs.readdir("/escape-dir"), (e: { code?: string }) => e.code === "EACCES");
		await assert.rejects(fs.stat("/escape-dir/secret.txt"), (e: { code?: string }) => e.code === "EACCES");
		await assert.rejects(fs.unlink("/escape-dir/secret.txt"), (e: { code?: string }) => e.code === "EACCES");
	} finally {
		await fsp.rm(base, { recursive: true, force: true });
	}
});

test("H1: DynamicMountRouterFs normalizes '..' segments and rejects cross-slot rename", async () => {
	const seen: string[] = [];
	const makeRecordingFs = (label: string) => ({
		async readFile(p: string) {
			seen.push(`${label}:readFile:${p}`);
			return new Uint8Array([1]);
		},
		async writeFile() {},
		async mkdir() {},
		async readdir() {
			return [];
		},
		async stat(p: string) {
			seen.push(`${label}:stat:${p}`);
			return { type: "file" as const, size: 1, mode: 0o644, mtimeMs: 0 };
		},
		async unlink() {},
		async rename(a: string, b: string) {
			seen.push(`${label}:rename:${a}->${b}`);
		},
	});

	const { DynamicMountRouterFs } = await import("../src/core/runtime-adapter.ts");
	const router = new DynamicMountRouterFs();
	router.register("m0", makeRecordingFs("m0"), false);
	router.register("m1", makeRecordingFs("m1"), false);

	// Normalized intra-slot path never contains '..'
	await router.readFile("/m0/sub/../file.txt");
	assert.ok(seen.includes("m0:readFile:/file.txt"), `expected normalized /file.txt, got ${seen.join(", ")}`);

	// Traversal outside slot fails with ENOENT and never invokes m0
	seen.length = 0;
	await assert.rejects(router.readFile("/m0/../../etc/passwd"), (e: { code?: string }) => e.code === "ENOENT");
	assert.equal(seen.length, 0, "backing FS m0 must not be called for escaping path");

	// Cross-slot rename after normalization fails with EINVAL
	await assert.rejects(router.rename("/m0/a", "/m0/../m1/b"), (e: { code?: string }) => e.code === "EINVAL");

	// Intra-slot normalized rename passes clean paths
	await router.rename("/m0/sub/../a", "/m0/b");
	assert.ok(seen.includes("m0:rename:/a->/b"), `expected normalized rename, got ${seen.join(", ")}`);
});

test("snapshot(): commit/hold/stop lifecycle, SnapshotCommitError, stopped ECONNABORTED, and cpu mismatch", async () => {
	const vm = await createKernel({ runtime: makeMockRuntime(), cpus: 2 });

	// commit failure throws SnapshotCommitError and leaves VM running
	await assert.rejects(
		vm.snapshot!({
			commit: () => {
				throw new Error("ENOENT: disk full");
			},
		}),
		(e: Error) => e instanceof SnapshotCommitError && /ENOENT/.test(e.message),
	);

	// commit + hold("continue") keeps VM running
	const s1 = await vm.snapshot!({
		commit: () => {},
		hold: () => "continue",
	});
	assert.equal(s1.cpus, 2);

	// cpu mismatch refused on restore
	await assert.rejects(
		createKernel({ runtime: makeMockRuntime(), cpus: 1, restore: s1 }),
		/snapshot:.*2 CPUs.*1/,
	);

	// commit + hold("stop") stops VM with expected reason
	const s2 = await vm.snapshot!({
		commit: () => {},
		hold: () => "stop",
	});
	assert.equal(s2.version, 1);
	const exited = await vm.exited;
	assert.equal(exited.reason, "stopped after a snapshot");

	// snapshot() on stopped kernel rejects with ECONNABORTED
	await assert.rejects(
		vm.snapshot!(),
		(e: { code?: string }) => e.code === "ECONNABORTED",
	);
});

test("snapshot() & restore: mounts survival, missing-mount refusal, readOnly mismatch, ESTALE, and worker mode", async () => {
	const mem = new MemFs({ "/keep.txt": new TextEncoder().encode("alive"), "/gone.txt": new TextEncoder().encode("bye") });
	const vm1 = await createKernel({
		runtime: makeMockRuntime(),
		mounts: { "/mnt/h": { fs: mem, readOnly: false } },
	});
	const snap = decodeKernelSnapshot(encodeKernelSnapshot(await vm1.snapshot!({ stop: true })));
	assert.equal((await vm1.exited).reason, "stopped after a snapshot");

	// Missing mount refused naming the mount path
	await assert.rejects(
		createKernel({ runtime: makeMockRuntime(), restore: snap }),
		/snapshot: the snapshot has a host file system at \/mnt\/h, which this machine is not given/,
	);

	// readOnly mismatch refused
	await assert.rejects(
		createKernel({ runtime: makeMockRuntime(), restore: snap, mounts: { "/mnt/h": { fs: mem, readOnly: true } } }),
		/\/mnt\/h is not read-only in the snapshot/,
	);

	// Delete a file between snapshot and restore -> ESTALE
	await mem.unlink("/gone.txt");
	const vm2 = await createKernel({
		runtime: makeMockRuntime(),
		restore: snap,
		mounts: { "/mnt/h": { fs: mem, readOnly: false } },
	});
	const restoredMount = vm2.mounts.get("/mnt/h")!.fs as MemFs;
	assert.equal(new TextDecoder().decode(await restoredMount.readFile("/keep.txt")), "alive");
	await assert.rejects(
		restoredMount.readFile("/gone.txt"),
		(e: { code?: string; errno?: number }) => e.code === "ESTALE" && e.errno === 116,
	);
	await vm2.stop();

	// worker: true snapshot({ stop: true })
	const wvm = await createKernel({ worker: true, runtime: makeMockRuntime(), cpus: 1 });
	const wsnap = await wvm.snapshot!({ stop: true });
	assert.equal(wsnap.version, 1);
	assert.equal((await wvm.exited).reason, "stopped after a snapshot");
});

test("vm.shm: ShmHost/ShmError contract, release/exit lifecycle, ECONNABORTED, and stats().shm (inline & worker)", async () => {
	// Disabled by default
	const noShm = await createKernel({ runtime: makeMockRuntime() });
	assert.equal(noShm.shm, undefined);
	assert.equal(noShm.stats().shm, undefined);
	await noShm.stop();

	// Inline enabled
	const vm = await createKernel({ runtime: makeMockRuntime(), shm: true });
	assert.ok(vm.shm);
	assert.equal(vm.shm.inPlace, true);

	const rejectsShm = (p: Promise<unknown>, code: string) =>
		assert.rejects(p, (e: Error & { code?: string }) => e.name === "ShmError" && e.code === code);

	await rejectsShm(vm.shm.open("missing"), "ENOENT");
	await rejectsShm(vm.shm.openId(999), "ENOENT");
	await rejectsShm(vm.shm.create("../bad", 16), "EINVAL");
	await rejectsShm(vm.shm.create("a/b", 16), "EINVAL");

	const h1 = await vm.shm.create("buf", 8192, { mode: 0o644 });
	assert.equal(h1.name, "buf");
	assert.equal(h1.origin, "host");
	assert.equal(h1.size, 8192);
	assert.equal(h1.pages, 2);
	assert.equal(h1.inPlace, true);
	await rejectsShm(vm.shm.create("buf", 16), "EEXIST");

	const payload = new Uint8Array([10, 20, 30, 40]);
	await h1.write(4094, payload);
	const vs = h1.views(4094, 4);
	assert.equal(vs.length, 2, "cross-page view splits on 4 KiB page boundary");
	assert.deepEqual([...vs[0]!], [10, 20]);
	assert.deepEqual([...vs[1]!], [30, 40]);

	const h2 = await vm.shm.open("buf");
	assert.deepEqual([...h2.readSync(4094, 4)], [10, 20, 30, 40]);
	assert.deepEqual([...(await h2.read(4094, 4))], [10, 20, 30, 40]);

	assert.equal(vm.stats().shm?.open, 2);
	assert.equal(vm.stats().shm?.writes, 1);
	assert.equal(vm.stats().shm?.bytesWritten, 4);
	assert.ok((vm.stats().shm?.inPlaceReads ?? 0) >= 3);

	// Closing initiator releases the other handle
	await h1.close();
	assert.equal(await h1.closed, "closed");
	assert.equal(await h2.closed, "released");
	assert.throws(() => h2.readSync(0, 1), (e: Error & { code?: string }) => e instanceof ShmError && e.code === "EBADF");

	// Guest export via registerGuestExport
	const gid = (vm.shm as ShmHost).registerGuestExport(new Uint8Array([7, 8, 9]));
	const gh = await vm.shm.openId(gid);
	assert.equal(gh.origin, "guest");
	assert.deepEqual([...gh.readSync(0, 3)], [7, 8, 9]);

	// Exit ends open handles with "exit" and rejects future calls with ECONNABORTED
	await vm.stop();
	assert.equal(await gh.closed, "exit");
	await rejectsShm(vm.shm.open("buf"), "ECONNABORTED");
	await rejectsShm(vm.shm.create("after", 16), "ECONNABORTED");
	await rejectsShm(vm.shm.openId(gid), "ECONNABORTED");

	// Worker mode vm.shm + stats().shm
	const wvm = await createKernel({ worker: true, runtime: makeMockRuntime(), shm: true });
	assert.ok(wvm.shm);
	const wf = await wvm.shm.create("wbuf", 64);
	await wf.write(0, new Uint8Array([1, 2, 3]));
	assert.deepEqual([...(await wf.read(0, 3))], [1, 2, 3]);
	assert.equal(wvm.stats().shm?.writes, 1);
	await wvm.stop();
	assert.equal(await wf.closed, "exit");
	await rejectsShm(wvm.shm.open("wbuf"), "ECONNABORTED");
});

test("MUST-FIX #1: adaptHostFsToKernelFS preserves st.mode bits (0o755 -> 0o100755 rw / 0o100555 ro)", async () => {
	const { adaptHostFsToKernelFS } = await import("../src/core/runtime-adapter.ts");
	const hostFs = {
		async readFile() { return new Uint8Array(0); },
		async writeFile() {},
		async mkdir() {},
		async readdir() { return []; },
		async stat(p: string) {
			if (p === "/script.sh") return { type: "file" as const, size: 10, mode: 0o100755, mtimeMs: 0 };
			if (p === "/bin") return { type: "dir" as const, size: 0, mode: 0o040750, mtimeMs: 0 };
			return { type: "file" as const, size: 0, mode: 0, mtimeMs: 0 };
		},
		async unlink() {},
	};
	const rw = adaptHostFsToKernelFS(hostFs, false);
	const ro = adaptHostFsToKernelFS(hostFs, true);
	assert.equal((await rw.getattr("/script.sh")).mode, 0o100755);
	assert.equal((await ro.getattr("/script.sh")).mode, 0o100555);
	assert.equal((await rw.getattr("/bin")).mode, 0o040750);
	assert.equal((await ro.getattr("/bin")).mode, 0o040550);
	assert.equal((await rw.getattr("/default.txt")).mode, 0o100644);
	assert.equal((await ro.getattr("/default.txt")).mode, 0o100444);
});

test("MUST-FIX #2: snapshot() trims trailing zero pages above 512 MiB and throws BootError when live bytes exceed 512 MiB", async () => {
	const { BootError } = await import("../src/core/load.ts");
	// 513 MiB linear memory (8208 pages of 64 KiB)
	const mem = new WebAssembly.Memory({ initial: 8208 });
	const view = new Uint8Array(mem.buffer);
	view[64] = 0x42; // live data in page 0 only

	const vm = await createKernel({ runtime: makeMockRuntime(mem) });
	try {
		const snap = await vm.snapshot!();
		assert.equal(snap.memory.byteLength, 65536, "trailing zero pages trimmed to 1 live 64 KiB page");
		assert.equal(snap.memory[64], 0x42);

		// Touch 285 MiB (live data above legacy 256 MiB cap, within default 512 MiB cap) -> must succeed
		view[285 * 1024 * 1024] = 0x77;
		const snap285 = await vm.snapshot!();
		assert.equal(snap285.memory.byteLength, 285 * 1024 * 1024 + 65536);
		assert.equal(snap285.memory[285 * 1024 * 1024], 0x77);

		// Touch the final page (> 512 MiB live) -> must throw BootError instead of returning empty memory
		view[512 * 1024 * 1024 + 16] = 0x99;
		await assert.rejects(
			vm.snapshot!(),
			(e: Error) => e instanceof BootError && /exceeds 512 MiB/.test(e.message),
		);
	} finally {
		await vm.stop();
	}
});

test("Low nit: xrgbToRgba handles unaligned src.byteOffset and zeroes tail rows in reused out", async () => {
	const { xrgbToRgba } = await import("../src/core/devices.ts");
	// 2x2 image with unaligned src (byteOffset = 1) containing only 1 row (2 pixels = 8 bytes)
	const backing = new Uint8Array(1 + 8);
	backing[1] = 0x33; backing[2] = 0x22; backing[3] = 0x11; backing[4] = 0x00; // RGB (0x11,0x22,0x33)
	backing[5] = 0x66; backing[6] = 0x55; backing[7] = 0x44; backing[8] = 0x00; // RGB (0x44,0x55,0x66)
	const unaligned = backing.subarray(1);
	const out = new Uint8ClampedArray(2 * 2 * 4).fill(0xaa);
	const res = xrgbToRgba(unaligned, 2, 2, out);
	assert.equal(res, out);
	assert.deepEqual([...res.subarray(0, 8)], [0x11, 0x22, 0x33, 0xff, 0x44, 0x55, 0x66, 0xff]);
	assert.deepEqual([...res.subarray(8, 16)], [0, 0, 0, 0, 0, 0, 0, 0]);
});

test("Wave 3 #1: loadKernelModule() refuses HTML pages with BootError('download', ...)", async () => {
	const { BootError, loadKernelModule } = await import("../src/core/load.ts");
	const page = "\uFEFF\n  <!doctype html><html><body></body></html>\n";
	await assert.rejects(
		loadKernelModule(new TextEncoder().encode(page)),
		(e: Error) => e instanceof BootError && e.stage === "download" && /The kernel's bytes are an HTML page, not the kernel/.test(e.message),
	);
	await assert.rejects(
		loadKernelModule(new Response(page, { headers: { "content-type": "text/html" } })),
		(e: Error) => e instanceof BootError && e.stage === "download" && /an HTML page, not the kernel/.test(e.message),
	);
	const viteUrl = "http://127.0.0.1:5173/node_modules/.vite/deps/unkernel.wasm";
	const origFetch = globalThis.fetch;
	globalThis.fetch = async () => new Response(page, { headers: { "content-type": "text/html" } });
	try {
		await assert.rejects(
			loadKernelModule(viteUrl),
			(e: Error) => e instanceof BootError && e.stage === "download" && /an HTML page, not the kernel.*optimizeDeps\.exclude/.test(e.message),
		);
	} finally {
		globalThis.fetch = origFetch;
	}
});

test("Wave 3 #2: WorkerKernel.sync({ timeout }) round-trips and resolves false on timeout", async () => {
	const { WorkerKernel } = await import("../src/core/worker-kernel.ts");
	let handler: ((msg: unknown) => void) | undefined;
	const transport = {
		postMessage(req: { id: number; op: string }) {
			if (req.op === "boot") {
				queueMicrotask(() => handler?.({ type: "reply", id: req.id, ok: true, result: { cmdline: "", memoryMiB: 64, memory64: false } }));
			} else if (req.op === "deviceStats") {
				queueMicrotask(() => handler?.({ type: "reply", id: req.id, ok: true, result: {} }));
			}
			// intentionally never reply to "sync" to trigger timeout
		},
		onMessage(cb: (msg: unknown) => void) {
			handler = cb;
			return () => { handler = undefined; };
		},
		terminate() {},
	};
	const wk = new WorkerKernel(transport as never);
	await wk.boot();
	const timedOut = await wk.sync({ timeout: 25 });
	assert.equal(timedOut, false);
});

test("Wave 3 #3: createKernel({ worker: true }) rejects non-transferable device objects naming spec alternative", async () => {
	const disk = { sectorSize: 512, sizeBytes: 1 << 20, read: () => new Uint8Array(0) };
	await assert.rejects(
		createKernel({ worker: true, runtime: makeMockRuntime(), disks: [{ kind: "file", path: "/nonexistent" }, disk] }),
		(e: Error) =>
			e.name === "BootError" &&
			/disks\[1\] is a BlockDevice object, which cannot cross to the worker; pass a spec instead: \{ kind: "file", path \}/.test(e.message),
	);
	const backend = { sendFrame() {}, onFrame() { return () => {}; }, close() {} };
	await assert.rejects(
		createKernel({ worker: true, runtime: makeMockRuntime(), net: backend as never }),
		(e: Error) =>
			e.name === "BootError" &&
			/net is a NetDevice or NetBackend object.*\{ kind: "net", backend: \{ kind: "direct" \} \}/.test(e.message),
	);
});

test("Wave 3 #4: runtime vm.mount() rejects with MountError('ENODEV') when vsock: false", async () => {
	const { MountError } = await import("@wasys-dev/unkernel/core/internals");
	const vm = await createKernel({
		runtime: makeMockRuntime(),
		vsock: false,
		mounts: { "/mnt/boot": new MemFs({ "/ok.txt": new TextEncoder().encode("boot") }) },
	});
	try {
		assert.ok(vm.mounts.has("/mnt/boot"), "boot-time virtiofs mount still works with vsock: false");
		await assert.rejects(
			vm.mount("/mnt/late", new MemFs()),
			(e: Error & { code?: string }) => e instanceof MountError && e.code === "ENODEV",
		);
	} finally {
		await vm.stop();
	}
});

test("Wave 3 polish: createKernel({ worker: true }) rejects raw serial/usb/bluetooth/camera/tailscale objects", async () => {
	const liveObj = { write() {}, close() {} };
	await assert.rejects(
		createKernel({ worker: true, runtime: makeMockRuntime(), serial: { ports: 1, attach: [liveObj as never] } }),
		(e: Error) => e.name === "BootError" && /serial.*non-transferable.*\{ ports \}/.test(e.message),
	);
	await assert.rejects(
		createKernel({ worker: true, runtime: makeMockRuntime(), usb: { ports: 1, attach: [liveObj as never] } }),
		(e: Error) => e.name === "BootError" && /usb.*non-transferable.*\{ ports \}/.test(e.message),
	);
	await assert.rejects(
		createKernel({ worker: true, runtime: makeMockRuntime(), bluetooth: { attach: liveObj as never } }),
		(e: Error) => e.name === "BootError" && /bluetooth.*non-transferable/.test(e.message),
	);
	await assert.rejects(
		createKernel({ worker: true, runtime: makeMockRuntime(), camera: liveObj as never }),
		(e: Error) => e.name === "BootError" && /camera.*non-transferable/.test(e.message),
	);
	await assert.rejects(
		createKernel({ worker: true, runtime: makeMockRuntime(), net: { kind: "net", backend: { kind: "direct" }, tailscale: liveObj as never } }),
		(e: Error) => e.name === "BootError" && /net\.tailscale.*non-transferable/.test(e.message),
	);
});

test("Wave 9: AbortSignal cancellation on exec/connect (inline & worker), stats() display/evdev/sound, CowDisk NaN bounds", async () => {
	const { CowDisk, MemoryOverlayStore } = await import("../src/core/disk.ts");
	const { PtyError } = await import("@wasys-dev/unkernel/core/internals");

	// Inline KernelInstance: stats() includes display, evdev, sound; pre-aborted exec/connect throw PtyError("ABORTED")
	const vm = await createKernel({ runtime: makeMockRuntime(), display: true, sound: true });
	try {
		const st = vm.stats();
		assert.deepEqual(st.display, { attaches: 0, detaches: 0 });
		assert.deepEqual(st.evdev, { delivered: 0, dropped: 0 });
		assert.equal(st.sound?.opens, 0);

		await assert.rejects(
			vm.exec("echo", ["hi"], { signal: AbortSignal.abort() }),
			(e: Error & { code?: string }) => e instanceof PtyError && e.code === "ABORTED",
		);
		await assert.rejects(
			vm.connect!(1234, { signal: AbortSignal.abort() }),
			(e: Error & { code?: string }) => e instanceof PtyError && e.code === "ABORTED",
		);
	} finally {
		await vm.stop();
	}

	// WorkerKernel: strips AbortSignal from RPC payload & rejects immediately on pre-abort or mid-flight abort
	const { WorkerKernel } = await import("../src/core/worker-kernel.ts");
	let handler: ((msg: unknown) => void) | undefined;
	let sawSignalProp = false;
	const transport = {
		postMessage(req: { id: number; op: string; opts?: Record<string, unknown> }) {
			if (req.op === "boot") {
				queueMicrotask(() => handler?.({ type: "reply", id: req.id, ok: true, result: { cmdline: "", memoryMiB: 64, memory64: false } }));
			} else if (req.op === "deviceStats") {
				queueMicrotask(() => handler?.({ type: "reply", id: req.id, ok: true, result: {} }));
			} else if (req.op === "exec") {
				if (req.opts && "signal" in req.opts) sawSignalProp = true;
				// deliberately leave pending for mid-flight abort
			}
		},
		onMessage(cb: (msg: unknown) => void) {
			handler = cb;
			return () => { handler = undefined; };
		},
		terminate() {},
	};
	const wk = new WorkerKernel(transport as never);
	await wk.boot();
	await assert.rejects(
		wk.exec("echo", ["hi"], { signal: AbortSignal.abort() }),
		(e: Error & { code?: string }) => e instanceof PtyError && e.code === "ABORTED",
	);
	await assert.rejects(
		wk.connect(1234, { signal: AbortSignal.abort() }),
		(e: Error & { code?: string }) => e instanceof PtyError && e.code === "ABORTED",
	);
	const ac = new AbortController();
	const p = wk.exec("sleep", ["10"], { signal: ac.signal });
	setTimeout(() => ac.abort(), 15);
	await assert.rejects(
		p,
		(e: Error & { code?: string }) => e instanceof PtyError && e.code === "ABORTED",
	);
	assert.equal(sawSignalProp, false, "AbortSignal must be stripped before Worker postMessage");

	// CowDisk rejects NaN / non-integer offset & length with RangeError
	const base = {
		sectorSize: 512,
		sizeBytes: 65536,
		read: async () => new Uint8Array(65536),
	};
	const cow = new CowDisk(base, { overlay: new MemoryOverlayStore() });
	await assert.rejects(cow.read(Number.NaN, 512), RangeError);
	await assert.rejects(cow.read(0, Number.POSITIVE_INFINITY), RangeError);
	await assert.rejects(cow.write(Number.NaN, new Uint8Array(4)), RangeError);
	await assert.rejects(cow.write(1.5, new Uint8Array(4)), RangeError);
});

test("Wave 10: ShmHost export parity, WorkerKernel.mounts getter, and full node/web unkernel export diff", async () => {
	const INTERNAL_SWITCH_HELPERS = new Set([
		"UNKERNEL_BACKEND_CAPABILITIES",
		"applyOnDemandUnkernelAssetOptions",
		"createKernelWithWasysSwitch",
		"registerUnkernelBackend",
	]);
	const unkernelNode = await import("@wasys-dev/unkernel/node");
	const unkernelWeb = await import("@wasys-dev/unkernel/web");
	const wasysNode = await import("../dist/node.js");
	const wasysWeb = await import("../dist/web.js");

	assert.equal(typeof wasysNode.ShmHost, "function");
	assert.equal(typeof wasysWeb.ShmHost, "function");

	for (const k of Object.keys(unkernelNode)) {
		if (INTERNAL_SWITCH_HELPERS.has(k)) continue;
		assert.ok(k in wasysNode, `missing @wasys-dev/unkernel/node export in wasys/node: ${k}`);
	}
	for (const k of Object.keys(unkernelWeb)) {
		if (INTERNAL_SWITCH_HELPERS.has(k)) continue;
		assert.ok(k in wasysWeb, `missing @wasys-dev/unkernel/web export in wasys/web: ${k}`);
	}

	// WorkerKernel.mounts getter reflects mounted paths
	const { WorkerKernel } = await import("../src/core/worker-kernel.ts");
	let handler: ((msg: unknown) => void) | undefined;
	const transport = {
		postMessage(req: { id: number; op: string }) {
			if (req.op === "boot") {
				queueMicrotask(() => handler?.({ type: "reply", id: req.id, ok: true, result: { cmdline: "", memoryMiB: 64, memory64: false } }));
			} else if (req.op === "deviceStats") {
				queueMicrotask(() => handler?.({ type: "reply", id: req.id, ok: true, result: {} }));
			} else if (req.op === "mount" || req.op === "umount") {
				queueMicrotask(() => handler?.({ type: "reply", id: req.id, ok: true }));
			}
		},
		onMessage(cb: (msg: unknown) => void) {
			handler = cb;
			return () => { handler = undefined; };
		},
		terminate() {},
	};
	const wk = new WorkerKernel(transport as never);
	await wk.boot();
	assert.equal(wk.mounts.size, 0);
	const h = await wk.mount("/mnt/test", new MemFs());
	assert.equal(wk.mounts.has("/mnt/test"), true);
	await h.unmount();
	assert.equal(wk.mounts.has("/mnt/test"), false);
});

test("Wave 11: bootWithRuntime appends cpus===1 fast-boot cmdline defaults without mutating vm.cmdline, and Profiler/profileOff exported", async () => {
	const wasysNode = await import("../dist/node.js");
	const wasysWeb = await import("../dist/web.js");
	assert.equal(typeof wasysNode.Profiler, "function");
	assert.equal(typeof wasysNode.profileOff, "function");
	assert.equal(typeof wasysWeb.Profiler, "function");
	assert.equal(typeof wasysWeb.profileOff, "function");

	const capturedArgs: Array<string[] | undefined> = [];
	const capturedMemoryMiB: Array<number | undefined> = [];
	const recordingRuntime: KernelRuntimeModule = {
		async bootMachine(bootOpts) {
			capturedArgs.push(bootOpts.args ? [...bootOpts.args] : undefined);
			capturedMemoryMiB.push(bootOpts.memoryMiB);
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

	const vm1 = await createKernel({ runtime: recordingRuntime, cpus: 1 });
	await vm1.stop();
	assert.equal(vm1.cmdline, "console=ttyS0 kw.aslr=0");
	assert.ok(capturedArgs[0]?.includes("rcupdate.rcu_expedited=1"));
	assert.ok(capturedArgs[0]?.includes("dhash_entries=4096"));
	assert.ok(capturedArgs[0]?.includes("ihash_entries=4096"));
	assert.ok(capturedArgs[0]?.includes("thash_entries=1024"));
	assert.ok(capturedArgs[0]?.includes("uhash_entries=256"));

	const vmOverride = await createKernel({
		runtime: recordingRuntime,
		cpus: 1,
		cmdline: "console=hvc0 dhash_entries=8192",
	});
	await vmOverride.stop();
	assert.equal(vmOverride.cmdline, "console=hvc0 dhash_entries=8192");
	assert.ok(capturedArgs[1]?.includes("dhash_entries=8192"));
	assert.ok(!capturedArgs[1]?.includes("dhash_entries=4096"));
	assert.ok(capturedArgs[1]?.includes("rcupdate.rcu_expedited=1"));

	const vmSmp = await createKernel({ runtime: recordingRuntime, cpus: 2, memoryMiB: 256 });
	await vmSmp.stop();
	assert.ok(!capturedArgs[2]?.includes("rcupdate.rcu_expedited=1"));
	assert.ok(!capturedArgs[2]?.includes("dhash_entries=4096"));
	assert.equal(capturedMemoryMiB[0], 512);
	assert.equal(capturedMemoryMiB[2], 256);
});

test("Wave 24b: HostFs openRead/readRange fast path eliminates O(N^2) virtio-fs reads and enforces C1 symlink jail", async () => {
	const { adaptHostFsToKernelFS, adaptHostFsToVirtioFS, DynamicMountRouterFs } = await import("../src/core/runtime-adapter.ts");
	const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-readrange-"));
	const outside = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-outside-"));
	try {
		const secretPath = path.join(outside, "secret.txt");
		await fsp.writeFile(secretPath, "top-secret");
		const dataPath = path.join(dir, "data.bin");
		const payload = new Uint8Array(64 * 1024);
		for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
		await fsp.writeFile(dataPath, payload);
		await fsp.symlink(secretPath, path.join(dir, "escape.link"));

		const hfs = nodeFs(dir, { readOnly: true });
		const slice = await hfs.readRange!("/data.bin", 100, 32);
		assert.deepEqual(slice, payload.subarray(100, 132));
		assert.equal((await hfs.readRange!("/data.bin", 100, 0)).byteLength, 0);
		assert.equal((await hfs.readRange!("/data.bin", payload.length - 8, 64)).byteLength, 8);
		await assert.rejects(() => Promise.resolve(hfs.readRange!("/escape.link", 0, 10)), /EACCES/);
		await assert.rejects(() => Promise.resolve(hfs.openRead!("/escape.link")), /EACCES/);

		// Verify adaptHostFsToVirtioFS uses openRead once and closes on release(node, handle)
		let openCalls = 0;
		let readFileCalls = 0;
		let closeCalls = 0;
		const wrapped = {
			...hfs,
			async readFile(p: string) {
				readFileCalls++;
				return hfs.readFile(p);
			},
			async openRead(p: string) {
				openCalls++;
				const rh = await hfs.openRead!(p);
				return {
					read: (off: number, len: number) => rh.read(off, len),
					close: async () => {
						closeCalls++;
						await rh.close();
					},
				};
			},
		};
		const vfs = adaptHostFsToVirtioFS(wrapped, true);
		const node = await vfs.lookup(vfs.root, "data.bin");
		assert.ok(node);
		const handle = await vfs.open!(node);
		const c1 = await vfs.read!(node, handle, 0n, 4096);
		const c2 = await vfs.read!(node, handle, 4096n, 4096);
		await vfs.release!(node, handle);
		assert.equal(openCalls, 1);
		assert.equal(closeCalls, 1);
		assert.equal(readFileCalls, 0);
		assert.deepEqual(c1, payload.subarray(0, 4096));
		assert.deepEqual(c2, payload.subarray(4096, 8192));

		// Verify adaptHostFsToKernelFS falls back to readRange when openRead is absent
		let rangeCalls = 0;
		const rangeOnly = {
			readFile: async () => {
				throw new Error("should not call readFile");
			},
			readRange: async (_p: string, off: number, len: number) => {
				rangeCalls++;
				return payload.subarray(off, off + len);
			},
			writeFile: async () => {},
			mkdir: async () => {},
			readdir: async () => [],
			stat: hfs.stat,
			unlink: async () => {},
		};
		const kfs = adaptHostFsToKernelFS(rangeOnly, true);
		const kh = await kfs.open!("/data.bin");
		const kr = await kfs.read!("/data.bin", kh, 128n, 16);
		assert.equal(rangeCalls, 1);
		assert.deepEqual(kr, payload.subarray(128, 144));

		// Verify DynamicMountRouterFs forwards readRange and openRead
		const router = new DynamicMountRouterFs();
		router.register("slot0", hfs, true);
		const rs = await router.readRange("/slot0/data.bin", 256, 32);
		assert.deepEqual(rs, payload.subarray(256, 288));
		assert.equal(rs.byteOffset, 0);
		assert.equal(rs.buffer.byteLength, rs.byteLength);
		const rh = await router.openRead("/slot0/data.bin");
		try {
			const r2 = await rh.read(512, 32);
			assert.deepEqual(r2, payload.subarray(512, 544));
			assert.equal(r2.byteOffset, 0);
			assert.equal(r2.buffer.byteLength, r2.byteLength);
		} finally {
			await rh.close();
		}

		// Turn 33 (a): dedicated non-pooled ArrayBuffer on short read
		const tail = await hfs.readRange!("/data.bin", payload.length - 8, 64);
		assert.equal(tail.byteLength, 8);
		assert.equal(tail.byteOffset, 0);
		assert.equal(tail.buffer.byteLength, 8);

		// Turn 33 (b): write-only (chmod 0200) file succeeds at open() and only fails on read()
		const woPath = path.join(dir, "writeonly.bin");
		await fsp.writeFile(woPath, "wo");
		await fsp.chmod(woPath, 0o200);
		const woNode = await vfs.lookup(vfs.root, "writeonly.bin");
		assert.ok(woNode);
		const woHandle = await vfs.open!(woNode);
		if (typeof process.getuid === "function" && process.getuid() !== 0) {
			await assert.rejects(() => vfs.read!(woNode, woHandle, 0n, 2), /EACCES|EPERM/);
		}
		await vfs.release!(woNode, woHandle);

		// Turn 33 (c): bounded LRU eviction (>64 open handles without release) transparently re-opens
		const lruDir = path.join(dir, "lru");
		await fsp.mkdir(lruDir);
		const handles: Array<{ rh: Awaited<ReturnType<NonNullable<typeof hfs.openRead>>>; expected: number }> = [];
		const lruFs = nodeFs(lruDir, { readOnly: true, maxOpenReadHandles: 64 });
		for (let i = 0; i < 70; i++) {
			await fsp.writeFile(path.join(lruDir, `f${i}.bin`), new Uint8Array([i]));
		}
		for (let i = 0; i < 70; i++) {
			const h = await lruFs.openRead!(`/f${i}.bin`);
			handles.push({ rh: h, expected: i });
			const b = await h.read(0, 1);
			assert.equal(b[0], i);
			assert.equal(b.byteOffset, 0);
			assert.equal(b.buffer.byteLength, 1);
		}
		// Evicted handle #0 must transparently re-open and return the right byte
		const reopened = await handles[0]!.rh.read(0, 1);
		assert.equal(reopened[0], 0);
		for (const item of handles) await item.rh.close();

		// Turn 33 (d): closeAllHandles() tears down unreleased handles
		let leakedCloseCalls = 0;
		const leakFs = {
			...hfs,
			async openRead(p: string) {
				const inner = await hfs.openRead!(p);
				return {
					read: (off: number, len: number) => inner.read(off, len),
					close: async () => {
						leakedCloseCalls++;
						await inner.close();
					},
				};
			},
		};
		const leakVfs = adaptHostFsToVirtioFS(leakFs, true);
		const ln = await leakVfs.lookup(leakVfs.root, "data.bin");
		assert.ok(ln);
		await leakVfs.open!(ln);
		await leakVfs.closeAllHandles!();
		assert.equal(leakedCloseCalls, 1);
	} finally {
		await fsp.rm(dir, { recursive: true, force: true });
		await fsp.rm(outside, { recursive: true, force: true });
	}
});

test("Wave 26: HostFs writeRange fast path eliminates O(N^2) virtio-fs writes and enforces RO + C1 jail", async () => {
	const { adaptHostFsToKernelFS, DynamicMountRouterFs } = await import("../src/core/runtime-adapter.ts");
	const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-writerange-"));
	const outside = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-wroutside-"));
	try {
		const secretPath = path.join(outside, "secret.txt");
		await fsp.writeFile(secretPath, "orig");
		await fsp.symlink(secretPath, path.join(dir, "escape.link"));

		const rwFs = nodeFs(dir, { readOnly: false });
		const roFs = nodeFs(dir, { readOnly: true });

		// Sequential + sparse offset writeRange (creates file on ENOENT, then overwrites)
		const n1 = await rwFs.writeRange!("/sparse.bin", 0, new Uint8Array([1, 2, 3, 4]));
		assert.equal(n1, 4);
		const n2 = await rwFs.writeRange!("/sparse.bin", 16, new Uint8Array([9, 8]));
		assert.equal(n2, 2);
		const n3 = await rwFs.writeRange!("/sparse.bin", 2, new Uint8Array([7, 6]));
		assert.equal(n3, 2);
		const full = await rwFs.readFile("/sparse.bin");
		assert.equal(full.byteLength, 18);
		assert.deepEqual(full.subarray(0, 4), new Uint8Array([1, 2, 7, 6]));
		assert.deepEqual(full.subarray(16, 18), new Uint8Array([9, 8]));

		// RO rejection + C1 symlink jail rejection
		await assert.rejects(() => Promise.resolve(roFs.writeRange!("/sparse.bin", 0, new Uint8Array([1]))), /EROFS/);
		await assert.rejects(() => Promise.resolve(rwFs.writeRange!("/escape.link", 0, new Uint8Array([1]))), /EACCES/);
		assert.equal(await fsp.readFile(secretPath, "utf8"), "orig");

		// adaptHostFsToKernelFS.write() prefers writeRange without calling readFile/writeFile
		let writeRangeCalls = 0;
		const rangeOnly = {
			...rwFs,
			async readFile() {
				throw new Error("should not call readFile");
			},
			async writeFile() {
				throw new Error("should not call writeFile");
			},
			async writeRange(p: string, off: number, data: Uint8Array) {
				writeRangeCalls++;
				return rwFs.writeRange!(p, off, data);
			},
		};
		const kfs = adaptHostFsToKernelFS(rangeOnly, false);
		const written = await kfs.write!("/kfs.bin", { path: "/kfs.bin" }, 4n, new Uint8Array([5, 6, 7]));
		assert.equal(written, 3);
		assert.equal(writeRangeCalls, 1);
		assert.deepEqual((await rwFs.readFile("/kfs.bin")).subarray(4, 7), new Uint8Array([5, 6, 7]));

		// DynamicMountRouterFs forwarding + RO slot rejection
		const router = new DynamicMountRouterFs();
		router.register("rw", rwFs, false);
		router.register("ro", rwFs, true);
		assert.equal(await router.writeRange("/rw/dyn.bin", 8, new Uint8Array([0xaa, 0xbb])), 2);
		assert.deepEqual((await rwFs.readFile("/dyn.bin")).subarray(8, 10), new Uint8Array([0xaa, 0xbb]));
		await assert.rejects(
			() => router.writeRange("/ro/dyn.bin", 0, new Uint8Array([1])),
			(err: unknown) => (err as { code?: string })?.code === "EROFS",
		);

		// Turn 37: concurrent create/writeRange at non-overlapping offsets never truncates
		const [c1, c2] = await Promise.all([
			rwFs.writeRange!("/concurrent.bin", 0, new Uint8Array([0x11, 0x22, 0x33, 0x44])),
			rwFs.writeRange!("/concurrent.bin", 64, new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd])),
		]);
		assert.equal(c1, 4);
		assert.equal(c2, 4);
		const concBuf = await rwFs.readFile("/concurrent.bin");
		assert.equal(concBuf.byteLength, 68);
		assert.deepEqual(concBuf.subarray(0, 4), new Uint8Array([0x11, 0x22, 0x33, 0x44]));
		assert.deepEqual(concBuf.subarray(64, 68), new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]));
	} finally {
		await fsp.rm(dir, { recursive: true, force: true });
		await fsp.rm(outside, { recursive: true, force: true });
	}
});

test("Wave 67: buildBaseInitramfs excludes *.bak*, *.tmp, and *.orig backup files from rootfs", async () => {
	const { shouldIncludeRootfsEntry } = await import("../scripts/build-base-initramfs.mjs");
	assert.equal(shouldIncludeRootfsEntry("/tmp/rootfs/FEX"), true);
	assert.equal(shouldIncludeRootfsEntry("/tmp/rootfs/FEXServer"), true);
	assert.equal(shouldIncludeRootfsEntry("/tmp/rootfs/bin/busybox"), true);
	assert.equal(shouldIncludeRootfsEntry("/tmp/rootfs/FEX.bak"), false);
	assert.equal(shouldIncludeRootfsEntry("/tmp/rootfs/FEX.bak-cd5be252"), false);
	assert.equal(shouldIncludeRootfsEntry("/tmp/rootfs/FEXServer.bak.1"), false);
	assert.equal(shouldIncludeRootfsEntry("/tmp/rootfs/FEX.bak_old"), false);
	assert.equal(shouldIncludeRootfsEntry("/tmp/rootfs/foo.tmp"), false);
	assert.equal(shouldIncludeRootfsEntry("/tmp/rootfs/foo.orig"), false);
	assert.equal(shouldIncludeRootfsEntry("/tmp/rootfs/libbackup.so"), true);
});

test("Wave 70: findLiveMemoryEnd 8x BigUint64Array scan handles aligned, unaligned, partial-page, and zero buffers", async () => {
	const { findLiveMemoryEnd } = await import("../src/core/kernel.ts");
	const page = 65536;

	// Empty and all-zero buffers
	assert.equal(findLiveMemoryEnd(new Uint8Array(0), page), 0);
	assert.equal(findLiveMemoryEnd(new Uint8Array(page * 4), page), 0);

	// 8B-aligned: hits across page boundaries & 8-qword unroll boundaries
	const aligned = new Uint8Array(page * 5);
	aligned[0] = 1;
	assert.equal(findLiveMemoryEnd(aligned, page), page);
	aligned[page + 8] = 0x42;
	assert.equal(findLiveMemoryEnd(aligned, page), page * 2);
	aligned[page * 3 + page - 1] = 0xff; // very last byte of page 3
	assert.equal(findLiveMemoryEnd(aligned, page), page * 4);
	aligned[page * 3 + page - 1] = 0;
	aligned[page * 2 + 57] = 7; // inside trailing unroll remainder (< 64B)
	assert.equal(findLiveMemoryEnd(aligned, page), page * 3);

	// Unaligned byteOffset (4B-aligned u32 path & 1B-aligned byte path)
	const backing = new Uint8Array(page * 3 + 16);
	for (const off of [1, 2, 3, 4, 7]) {
		const slice = backing.subarray(off, off + page * 2 + 13);
		slice.fill(0);
		assert.equal(findLiveMemoryEnd(slice, page), 0, `off=${off} zero`);
		slice[page - 1] = 0x11;
		assert.equal(findLiveMemoryEnd(slice, page), page, `off=${off} end-of-page-0`);
		slice[page * 2 + 12] = 0x22;
		assert.equal(findLiveMemoryEnd(slice, page), page * 2 + 13, `off=${off} partial-last-page`);
		slice.fill(0);
	}

	// Non-multiple-of-8 partial last page on 8B-aligned view (byte fallback on last page, u64 on full pages)
	const partial = new Uint8Array(page * 2 + 5);
	partial[page + 3] = 9;
	assert.equal(findLiveMemoryEnd(partial, page), page * 2);
	partial[page * 2 + 4] = 9;
	assert.equal(findLiveMemoryEnd(partial, page), page * 2 + 5);

	// Inline Wasm SIMD path: i32 non-shared WebAssembly.Memory
	const mem32 = new WebAssembly.Memory({ initial: 4, maximum: 4 });
	const v32 = new Uint8Array(mem32.buffer);
	assert.equal(findLiveMemoryEnd(v32, page, mem32, "i32"), 0, "i32 all-zero");
	v32[0] = 1;
	assert.equal(findLiveMemoryEnd(v32, page, mem32, "i32"), page, "i32 byte 0");
	// IEEE-754 -0.0 (0x8000000000000000 LE) must be detected as non-zero!
	v32[page * 2 + 7] = 0x80;
	assert.equal(findLiveMemoryEnd(v32, page, mem32, "i32"), page * 3, "i32 -0.0 bit pattern");
	v32[v32.byteLength - 1] = 0x01;
	assert.equal(findLiveMemoryEnd(v32, page, mem32, "i32"), v32.byteLength, "i32 last byte");

	// Inline Wasm SIMD path: i32 shared WebAssembly.Memory
	const mem32s = new WebAssembly.Memory({ initial: 4, maximum: 4, shared: true });
	const v32s = new Uint8Array(mem32s.buffer);
	assert.equal(findLiveMemoryEnd(v32s, page, mem32s, "i32"), 0, "i32 shared all-zero");
	v32s[page + 63] = 0x02;
	assert.equal(findLiveMemoryEnd(v32s, page, mem32s, "i32"), page * 2, "i32 shared mid-page");

	// Inline Wasm SIMD path: memory64 (i64) shared WebAssembly.Memory (when supported)
	try {
		const mem64 = new WebAssembly.Memory({ initial: 4n, maximum: 4n, shared: true, address: "i64" } as WebAssembly.MemoryDescriptor);
		const v64 = new Uint8Array(mem64.buffer);
		assert.equal(findLiveMemoryEnd(v64, page, mem64, "i64"), 0, "i64 all-zero");
		v64[page * 2 + 7] = 0x80;
		assert.equal(findLiveMemoryEnd(v64, page, mem64, "i64"), page * 3, "i64 -0.0 bit pattern");
		v64[v64.byteLength - 1] = 0xff;
		assert.equal(findLiveMemoryEnd(v64, page, mem64, "i64"), v64.byteLength, "i64 last byte");
	} catch {
		// Older Node builds without memory64 skip cleanly.
	}
});

test("Wave 74: stats() emits additive soundIn, camera, and vk counters when enabled", async () => {
	const vm = await createKernel({
		runtime: makeMockRuntime(),
		soundIn: true,
		camera: true,
		vk: true,
	});
	try {
		const st = vm.stats();
		assert.deepEqual(st.soundIn, { opens: 0, starts: 0, stops: 0, frames: 0, silentFrames: 0 });
		assert.deepEqual(st.camera, { starts: 0, stops: 0, frames: 0, blackFrames: 0 });
		assert.equal(st.vk?.enabled, true);
		assert.equal(st.vk?.commandsSubmitted, 0);
		// Existing fields remain intact
		assert.equal(typeof st.syscalls, "number");
		assert.equal(typeof st.jitBlocksCompiled, "number");
		assert.equal(typeof st.uptimeMs, "number");
	} finally {
		await vm.stop();
	}
});

test("Wave 75: isCachedCpioFresh invalidates stale cached cpios by mtime", async () => {
	const { isCachedCpioFresh } = await import("../scripts/build-base-initramfs.mjs");
	const fsp = await import("node:fs/promises");
	const os = await import("node:os");
	const path = await import("node:path");
	const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-cpio-fresh-"));
	try {
		const cpio = path.join(dir, "base.cpio");
		const fex = path.join(dir, "FEX");
		const missing = path.join(dir, "nonexistent");
		assert.equal(isCachedCpioFresh(cpio, [fex]), false, "missing cpio is stale");

		await fsp.writeFile(fex, "old");
		await fsp.writeFile(cpio, "cpio");
		const tOld = new Date("2026-01-01T00:00:00Z");
		const tMid = new Date("2026-01-01T00:01:00Z");
		const tNew = new Date("2026-01-01T00:02:00Z");
		await fsp.utimes(fex, tOld, tOld);
		await fsp.utimes(cpio, tMid, tMid);
		assert.equal(isCachedCpioFresh(cpio, [fex, missing]), true, "newer cpio is fresh and missing optional input ignored");

		await fsp.utimes(fex, tNew, tNew);
		assert.equal(isCachedCpioFresh(cpio, [fex]), false, "older cpio is invalidated when input is newer");
	} finally {
		await fsp.rm(dir, { recursive: true, force: true });
	}
});
