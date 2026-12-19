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
