import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createCodeArenaBridge, MountManager, bootWithRuntime } from "../src/core/index.ts";
import type { KernelRuntimeModule } from "../src/core/index.ts";
import { createNodeHostFs, nodeFs } from "../src/node.ts";
import { createWebWorkerTransport, type WebWorkerLike } from "../src/web.ts";

test("createNodeHostFs / nodeFs CRUD, traversal rejection, and readOnly enforcement", async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wasys-nodefs-"));
	try {
		assert.equal(createNodeHostFs, nodeFs);
		const rw = createNodeHostFs(tmpDir);

		await rw.mkdir("/sub/dir", { recursive: true });
		await rw.writeFile("/sub/dir/hello.txt", new TextEncoder().encode("world"));
		const data = await rw.readFile("/sub/dir/hello.txt");
		assert.equal(new TextDecoder().decode(data), "world");

		const st = await rw.stat("/sub/dir/hello.txt");
		assert.equal(st.type, "file");
		assert.equal(st.size, 5);

		const entries = await rw.readdir("/sub/dir");
		assert.deepEqual(entries, ["hello.txt"]);

		await rw.rename?.("/sub/dir/hello.txt", "/sub/dir/moved.txt");
		assert.deepEqual(await rw.readdir("/sub/dir"), ["moved.txt"]);

		await assert.rejects(() => rw.readFile("../etc/passwd"), (err: NodeJS.ErrnoException) => err.code === "EACCES");

		const ro = createNodeHostFs(tmpDir, { readOnly: true });
		assert.equal(new TextDecoder().decode(await ro.readFile("/sub/dir/moved.txt")), "world");
		await assert.rejects(
			() => ro.writeFile("/sub/dir/fail.txt", new Uint8Array([1])),
			(err: NodeJS.ErrnoException) => err.code === "EROFS",
		);
		await assert.rejects(() => ro.mkdir("/newdir"), (err: NodeJS.ErrnoException) => err.code === "EROFS");
		await assert.rejects(() => ro.unlink("/sub/dir/moved.txt"), (err: NodeJS.ErrnoException) => err.code === "EROFS");
		await assert.rejects(
			() => ro.rename?.("/sub/dir/moved.txt", "/sub/dir/nope.txt") ?? Promise.resolve(),
			(err: NodeJS.ErrnoException) => err.code === "EROFS",
		);

		await rw.unlink("/sub/dir/moved.txt");
		assert.deepEqual(await rw.readdir("/sub/dir"), []);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("bootWithRuntime forwards onWorkerMessage and captures code_cache_stats on codeArena", async () => {
	const received: Array<{ provider: string; message: unknown }> = [];
	const codeArena = createCodeArenaBridge({ enabled: true, cacheKey: "test-arena" });
	const mountMgr = new MountManager();

	const mockRuntime: KernelRuntimeModule = {
		async bootMachine(bootOpts) {
			bootOpts.onWorkerMessage?.("code-arena", {
				type: "code_cache_stats",
				stats: { hits: 12, misses: 3 },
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

	const handle = await bootWithRuntime(
		mockRuntime,
		{
			onWorkerMessage: (provider, message) => {
				received.push({ provider, message });
			},
		},
		mountMgr,
		codeArena,
		() => {},
		() => {},
	);

	assert.equal(received.length, 1);
	assert.equal(received[0]?.provider, "code-arena");
	assert.deepEqual(codeArena.stats, { hits: 12, misses: 3 });
	handle.close();
});

test("createWebWorkerTransport relays WorkerRpcRequest/WorkerRpcMessage and terminates cleanly", () => {
	const posted: unknown[] = [];
	const listeners = new Set<(ev: { data: unknown }) => void>();
	let terminated = false;
	const mockWorker: WebWorkerLike = {
		postMessage(msg) {
			posted.push(msg);
		},
		addEventListener(_type, fn) {
			listeners.add(fn);
		},
		removeEventListener(_type, fn) {
			listeners.delete(fn);
		},
		terminate() {
			terminated = true;
		},
	};

	const transport = createWebWorkerTransport(mockWorker);
	const received: unknown[] = [];
	const unsub = transport.onMessage((msg) => received.push(msg));

	transport.postMessage({ id: 1, op: "stats" });
	assert.deepEqual(posted, [{ id: 1, op: "stats" }]);

	for (const fn of listeners) {
		fn({ data: { type: "reply", id: 1, ok: true, result: { cpus: 1 } } });
	}
	assert.equal(received.length, 1);

	unsub();
	transport.terminate();
	assert.equal(terminated, true);
	assert.equal(listeners.size, 0);
});
