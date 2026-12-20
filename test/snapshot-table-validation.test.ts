import assert from "node:assert/strict";
import test from "node:test";

import { createSnapshot, deserializeSnapshot, serializeSnapshot } from "../src/core/snapshot.ts";

/** Build a snapshot blob with an attacker-controlled header. */
function blobWithHeader(header: unknown, payload = new Uint8Array(8)): Uint8Array {
	const headerBytes = new TextEncoder().encode(JSON.stringify(header));
	const out = new Uint8Array(12 + headerBytes.byteLength + payload.byteLength);
	out.set([0x57, 0x53, 0x4e, 0x50], 0);
	new DataView(out.buffer).setUint32(4, 1, true);
	new DataView(out.buffer).setUint32(8, headerBytes.byteLength, true);
	out.set(headerBytes, 12);
	out.set(payload, 12 + headerBytes.byteLength);
	return out;
}

test("deserializeSnapshot rejects corrupt chunk table entries with clean errors (no raw TypeError)", () => {
	for (const bad of [
		{ chunks: [null], files: [] },
		{ chunks: [{ index: "0", byteLength: 4 }], files: [] },
		{ chunks: [{ byteLength: 4 }], files: [] },
		{ chunks: [{ index: -1, byteLength: 4 }], files: [] },
		{ chunks: [{ index: 0, byteLength: 1.5 }], files: [] },
		{ chunks: [{ index: 0, byteLength: -4 }], files: [] },
	]) {
		assert.throws(
			() => deserializeSnapshot(blobWithHeader(bad)),
			(err: Error) => /corrupt chunk table entry/.test(err.message) && err.constructor === Error,
			`chunks=${JSON.stringify(bad.chunks)} must be rejected cleanly`,
		);
	}
});

test("deserializeSnapshot rejects corrupt file table entries with clean errors", () => {
	for (const bad of [
		{ chunks: [], files: [null] },
		{ chunks: [], files: [{ byteLength: 4 }] },
		{ chunks: [], files: [{ path: 42, byteLength: 4 }] },
		{ chunks: [], files: [{ path: "/a", byteLength: -1 }] },
	]) {
		assert.throws(
			() => deserializeSnapshot(blobWithHeader(bad, new Uint8Array(16))),
			(err: Error) => /corrupt file table entry/.test(err.message) && err.constructor === Error,
			`files=${JSON.stringify(bad.files)} must be rejected cleanly`,
		);
	}
});

test("valid snapshots with chunks and files still round-trip", async () => {
	const snap = await createSnapshot({
		arch: "arm64",
		memoryMiB: 128,
		cmdline: "console=hvc0",
		fsFiles: { "/etc/hostname": new TextEncoder().encode("box") },
		metadata: { tag: "t1" },
	});
	const bytes = serializeSnapshot(snap);
	const back = deserializeSnapshot(bytes);
	assert.equal(back.arch, "arm64");
	assert.equal(back.memoryMiB, 128);
	assert.equal(new TextDecoder().decode(back.fsFiles!["/etc/hostname"]), "box");
	assert.equal(back.metadata!.tag, "t1");
});
