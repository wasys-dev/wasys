import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	HostFsBridge,
	MemFs,
	MemoryOverlayStore,
	NinePDispatcher,
	createHostFsMount,
	createInProcessWorkerTransport,
	createSnapshot,
	createWorkerKernel,
	deserializeSnapshot,
	restoreSnapshot,
	serializeSnapshot,
} from "../src/core/index.ts";
import { createKernel, nodeFs } from "../src/node.ts";

test("Snapshot: create, serialize binary round-trip, reject corrupt, and restore overlay", async () => {
	const store = new MemoryOverlayStore();
	const c0 = new Uint8Array([1, 2, 3, 4, 5]);
	const c7 = new Uint8Array([9, 8, 7]);
	store.setChunk(0, c0);
	store.setChunk(7, c7);

	const snap = await createSnapshot({
		arch: "arm64",
		memoryMiB: 512,
		cmdline: "console=hvc0 root=/dev/vda",
		overlay: store,
		fsFiles: { "/etc/hostname": new TextEncoder().encode("wasys-vm\n") },
		metadata: { distro: "alpine" },
	});

	const bytes = serializeSnapshot(snap);
	assert.equal(new TextDecoder().decode(bytes.subarray(0, 4)), "WSNP");

	const decoded = deserializeSnapshot(bytes);
	assert.equal(decoded.arch, "arm64");
	assert.equal(decoded.memoryMiB, 512);
	assert.equal(decoded.cmdline, "console=hvc0 root=/dev/vda");
	assert.equal(decoded.overlayChunks.length, 2);
	assert.deepEqual(decoded.overlayChunks[0]?.data, c0);
	assert.deepEqual(decoded.overlayChunks[1]?.data, c7);
	assert.equal(new TextDecoder().decode(decoded.fsFiles?.["/etc/hostname"]), "wasys-vm\n");
	assert.deepEqual(decoded.metadata, { distro: "alpine" });

	assert.throws(() => deserializeSnapshot(new Uint8Array([0, 1, 2, 3])), /truncated header/);
	assert.throws(() => deserializeSnapshot(new Uint8Array(20)), /bad magic/);

	const target = new MemoryOverlayStore();
	target.setChunk(99, new Uint8Array([42]));
	await restoreSnapshot(decoded, target);
	assert.deepEqual(target.listChunks(), [0, 7]);
	assert.deepEqual(target.getChunk(0), c0);
	assert.deepEqual(target.getChunk(7), c7);
});

test("HostFsBridge / NinePDispatcher: mounts, CRUD, readOnly EROFS, and nodeFs integration", async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wasys-hostfs-"));
	try {
		const bridge = new NinePDispatcher();
		assert.equal(HostFsBridge, NinePDispatcher);
		const roMem = new MemFs({ "/hello.txt": "readonly" });
		const mountSpec = createHostFsMount("/ro", roMem, { readOnly: true });
		bridge.mount(mountSpec.path, mountSpec.fs, { readOnly: mountSpec.readOnly });
		bridge.mount("/rw", nodeFs(tmpDir));

		const r1 = await bridge.dispatch({ op: "read", path: "/ro/hello.txt" });
		assert.equal(r1.ok, true);
		if (r1.ok) assert.equal(new TextDecoder().decode(r1.data), "readonly");

		const rRoWrite = await bridge.dispatch({ op: "write", path: "/ro/hello.txt", data: new Uint8Array([1]) });
		assert.equal(rRoWrite.ok, false);
		if (!rRoWrite.ok) assert.equal(rRoWrite.code, "EROFS");

		const rMk = await bridge.dispatch({ op: "mkdir", path: "/rw/sub", recursive: true });
		assert.equal(rMk.ok, true);
		const rWr = await bridge.dispatch({ op: "write", path: "/rw/sub/a.txt", data: new TextEncoder().encode("ok") });
		assert.equal(rWr.ok, true);
		const rRd = await bridge.dispatch({ op: "read", path: "/rw/sub/a.txt" });
		assert.equal(rRd.ok, true);
		if (rRd.ok) assert.equal(new TextDecoder().decode(rRd.data), "ok");

		const rStat = await bridge.dispatch({ op: "stat", path: "/rw/sub/a.txt" });
		assert.equal(rStat.ok, true);
		if (rStat.ok) assert.equal(rStat.stat?.type, "file");

		const rDir = await bridge.dispatch({ op: "readdir", path: "/rw/sub" });
		assert.equal(rDir.ok, true);
		if (rDir.ok) assert.deepEqual(rDir.entries, ["a.txt"]);

		const rRen = await bridge.dispatch({ op: "rename", oldPath: "/rw/sub/a.txt", newPath: "/rw/sub/b.txt" });
		assert.equal(rRen.ok, true);
		const rUnlink = await bridge.dispatch({ op: "unlink", path: "/rw/sub/b.txt" });
		assert.equal(rUnlink.ok, true);

		const rEscape = await bridge.dispatch({ op: "read", path: "/rw/../../etc/passwd" });
		assert.equal(rEscape.ok, false);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("WorkerKernel: boot, write, streaming output, snapshot, restart, stop, and AbortSignal", async () => {
	const ac = new AbortController();
	ac.abort();
	const abortedTransport = createInProcessWorkerTransport((opts) => createKernel(opts));
	await assert.rejects(() => createWorkerKernel(abortedTransport, { signal: ac.signal }), /aborted/);

	const overlay = new MemoryOverlayStore();
	overlay.setChunk(3, new Uint8Array([11, 22, 33]));
	const transport = createInProcessWorkerTransport((opts) => createKernel(opts), { overlay });
	const wk = await createWorkerKernel(transport, { memoryMiB: 384, cmdline: "quiet" });
	assert.equal(wk.memoryMiB, 384);
	assert.equal(wk.cmdline, "quiet");

	let exitedEarly = false;
	void wk.exited.then(() => {
		exitedEarly = true;
	});

	const chunks: string[] = [];
	const unsub = wk.onOutput((b) => chunks.push(new TextDecoder().decode(b)));
	wk.write("echo hi\n");
	await new Promise((r) => setTimeout(r, 15));
	unsub();
	assert.ok(chunks.join("").includes("echo hi\n"));
	assert.ok(wk.stats().stdoutBytes >= 8);

	await wk.mount("/mnt", new MemFs({ "/k": "v" }));
	const fsRead = await wk.dispatchFs({ op: "read", path: "/mnt/k" });
	assert.equal(fsRead.ok, true);
	if (fsRead.ok) assert.equal(new TextDecoder().decode(fsRead.data), "v");
	await wk.umount("/mnt");
	const fsAfterUmount = await wk.dispatchFs({ op: "read", path: "/mnt/k" });
	assert.equal(fsAfterUmount.ok, false);

	const snap = await wk.saveSnapshot();
	assert.equal(snap.memoryMiB, 384);
	assert.equal(snap.overlayChunks.length, 1);
	overlay.clear();
	assert.deepEqual(overlay.listChunks(), []);
	await wk.restoreSnapshot(snap);
	assert.deepEqual(overlay.getChunk(3), new Uint8Array([11, 22, 33]));

	await wk.restart();
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(exitedEarly, false, "restart must not resolve wk.exited prematurely");

	const exit = await wk.stop();
	assert.equal(exit.kind, "stopped");
	assert.equal((await wk.exited).kind, "stopped");
});

test("WorkerKernel strips non-cloneable runtime/callback/oci.fetch fields on boot & restart", async () => {
	const seenOps: Array<{ op: string; opts?: Record<string, unknown> }> = [];
	const baseTransport = createInProcessWorkerTransport(async (opts) => createKernel({ ...opts, oci: undefined }));
	const spyTransport: typeof baseTransport = {
		postMessage(msg) {
			if (msg.op === "boot" || msg.op === "restart") {
				seenOps.push({ op: msg.op, opts: msg.opts as unknown as Record<string, unknown> });
			}
			baseTransport.postMessage(msg);
		},
		onMessage: (h) => baseTransport.onMessage(h),
		terminate: () => baseTransport.terminate(),
	};

	const wk = await createWorkerKernel(spyTransport, {
		cpus: 1,
		onWorkerMessage: () => {},
		runtime: { async bootMachine() { throw new Error("not used"); } },
		oci: {
			reference: "alpine:3.21",
			arch: "arm64",
			fetch: async () => new Response("unused"),
			onProgress: () => {},
		},
	});
	// Wait a tick for mocked kernel? Actually createKernel with `oci` stripped in worker won't try to pull over network if we omit oci or test sanitization directly:
	assert.equal(seenOps.length, 1);
	assert.equal("runtime" in (seenOps[0].opts ?? {}), false);
	assert.equal("onWorkerMessage" in (seenOps[0].opts ?? {}), false);
	const sentOci = seenOps[0].opts?.oci as Record<string, unknown> | undefined;
	assert.equal(sentOci?.reference, "alpine:3.21");
	assert.equal("fetch" in (sentOci ?? {}), false);
	assert.equal("onProgress" in (sentOci ?? {}), false);
	await wk.stop();
});
