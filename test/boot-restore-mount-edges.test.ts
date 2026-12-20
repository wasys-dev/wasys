import assert from "node:assert/strict";
import test from "node:test";

import { MemFs } from "../src/core/fs.ts";
import { deserializeSnapshot } from "../src/core/snapshot.ts";
import { MountError, createKernel, type KernelRuntimeModule } from "../src/node.ts";

function packHeaderJson(json: string): Uint8Array {
	const body = new TextEncoder().encode(json);
	const out = new Uint8Array(12 + body.byteLength);
	out.set([0x57, 0x53, 0x4e, 0x50], 0); // "WSNP"
	const dv = new DataView(out.buffer);
	dv.setUint32(4, 1, true);
	dv.setUint32(8, body.byteLength, true);
	out.set(body, 12);
	return out;
}

test("deserializeSnapshot rejects null, array, and primitive JSON headers cleanly", () => {
	for (const bad of ["null", "[]", "42", '"hello"']) {
		assert.throws(
			() => deserializeSnapshot(packHeaderJson(bad)),
			/Invalid snapshot: header missing chunk\/file tables/,
			`expected clean error for header JSON: ${bad}`,
		);
	}
});

test("mount() rejects empty path, normalizes ./.., and unregisters slot if exec throws", async () => {
	const vm = await createKernel({ vsock: false });
	try {
		await assert.rejects(
			() => vm.mount("", new MemFs()),
			(e: unknown) => e instanceof MountError && e.code === "EINVAL",
		);
		await assert.rejects(
			() => vm.mount("   ", new MemFs()),
			(e: unknown) => e instanceof MountError && e.code === "EINVAL",
		);
		await vm.mount("/data", new MemFs());
		await assert.rejects(
			() => vm.mount("/foo/../data/", new MemFs()),
			(e: unknown) => e instanceof MountError && e.code === "EBUSY",
		);
	} finally {
		await vm.stop();
	}

	const unregistered: string[] = [];
	const runtime: KernelRuntimeModule = {
		async bootMachine() {
			let resolveClosed!: () => void;
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream({ start(c) { c.close(); } }),
				closed: new Promise<void>((r) => { resolveClosed = r; }),
				close() { resolveClosed(); },
			};
		},
	};
	const vm2 = await createKernel({ runtime, vsock: true });
	try {
		// Override internal handle hooks to verify cleanup when exec() rejects mid-mount.
		const anyVm = vm2 as unknown as {
			runtimeHandle: {
				registerDynamicMount?: (slot: string, fs: unknown, ro: boolean) => void;
				unregisterDynamicMount?: (slot: string) => void;
			};
			exec: (...args: unknown[]) => Promise<never>;
		};
		anyVm.runtimeHandle.registerDynamicMount = () => {};
		anyVm.runtimeHandle.unregisterDynamicMount = (slot) => unregistered.push(slot);
		anyVm.exec = async () => {
			throw new Error("vsock disconnected");
		};
		await assert.rejects(() => vm2.mount("/dyn", new MemFs()), /vsock disconnected/);
		assert.equal(unregistered.length, 1, "dynamic mount slot must be unregistered when exec throws");
	} finally {
		await vm2.stop();
	}
});
