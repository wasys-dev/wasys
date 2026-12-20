import assert from "node:assert/strict";
import test from "node:test";

import { deserializeSnapshot } from "../src/core/snapshot.ts";
import { MemFs } from "../src/core/index.ts";
import { adaptHostFsToVirtioFS } from "../src/core/runtime-adapter.ts";

function blobWithFiles(files: Array<{ path: string; byteLength: number }>, payload = new Uint8Array(32)): Uint8Array {
	const headerBytes = new TextEncoder().encode(JSON.stringify({ version: 1, createdAt: "", arch: "x86_64", memoryMiB: 256, cmdline: "", chunks: [], files }));
	const out = new Uint8Array(12 + headerBytes.byteLength + payload.byteLength);
	out.set([0x57, 0x53, 0x4e, 0x50], 0);
	new DataView(out.buffer).setUint32(4, 1, true);
	new DataView(out.buffer).setUint32(8, headerBytes.byteLength, true);
	out.set(headerBytes, 12);
	out.set(payload, 12 + headerBytes.byteLength);
	return out;
}

test("a snapshot file named __proto__ becomes an own property, never a prototype mutation", () => {
	const snap = deserializeSnapshot(
		blobWithFiles([
			{ path: "__proto__", byteLength: 4 },
			{ path: "constructor", byteLength: 4 },
			{ path: "toString", byteLength: 4 },
		]),
	);
	const files = snap.fsFiles!;
	assert.ok(Object.prototype.hasOwnProperty.call(files, "__proto__"), "__proto__ must be an own property");
	assert.ok(Object.prototype.hasOwnProperty.call(files, "constructor"));
	assert.ok(Object.prototype.hasOwnProperty.call(files, "toString"));
	assert.ok(files["__proto__"] instanceof Uint8Array);
	assert.ok(files["constructor"] instanceof Uint8Array);
	assert.ok(files["toString"] instanceof Uint8Array);
	// The global prototype chain is untouched.
	assert.equal(({} as { polluted?: string }).polluted, undefined);
	// Normal reads still behave (no inherited Object members shadowed weirdly).
	assert.deepEqual(Object.keys(files).sort(), ["__proto__", "constructor", "toString"]);
});

// ---- runtime-adapter: rename overwriting a target evicts its stale interned nodes ----

function makeVfs(mfs: MemFs) {
	return adaptHostFsToVirtioFS(mfs, false, undefined as never);
}

test("rename onto an existing target keeps a single consistent node mapping", async () => {
	const mfs = new MemFs();
	mfs.mkdir("/d"); // empty target directory
	mfs.mkdir("/e");
	mfs.writeFile("/e/x.txt", new TextEncoder().encode("v"));
	const vfs = makeVfs(mfs);
	const targetBefore = await vfs.lookup!(vfs.root, "d");
	const srcBefore = await vfs.lookup!(vfs.root, "e");
	assert.ok(targetBefore && srcBefore);
	await vfs.rename!(vfs.root, "e", vfs.root, "d");
	// The source's interned node identity survives, now at the target path.
	const after = await vfs.lookup!(vfs.root, "d");
	assert.ok(after, "target resolves after the rename");
	assert.equal(after!.path, "/d");
	assert.equal(await vfs.lookup!(vfs.root, "e"), undefined, "source path no longer resolves");
	// The moved file resolves under the new location via the same node object.
	const inner = await vfs.lookup!(after!, "x.txt");
	assert.equal(inner!.path, "/d/x.txt");
	assert.equal(new TextDecoder().decode(mfs.readFile("/d/x.txt")), "v");
	// The evicted pre-rename target node no longer masquerades as the mapping.
	assert.notEqual(after, targetBefore);
});
