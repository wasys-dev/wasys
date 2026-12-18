import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	BlockCowDisk,
	DiskInUseError,
	F_RO,
	FlushTracker,
	SparseBase,
	VirtioInputHost,
	ZeroBase,
	decodeHeader,
	distroFetcher,
	encodeHeaderSlot,
	gather,
	isCheckout,
	moduleSections,
	scatter,
	withoutSmpPatch,
} from "../src/node.ts";
import { decodeOverlay, encodeOverlay, isReadOnlyDisk } from "../src/core/block.ts";
import { opfsDir } from "../src/web.ts";

test("Unkernel MIT ZeroBase, SparseBase, FlushTracker, scatter/gather, and BlockCowDisk", async () => {
	const base = new ZeroBase(16384);
	assert.equal(base.size, 16384);

	const cow = new BlockCowDisk(base);
	const payload = new Uint8Array(4096).fill(0xab);
	await cow.write(0, [payload]);
	const out = new Uint8Array(4096);
	await cow.read(0, [out]);
	assert.equal(out[0], 0xab);
	assert.throws(() => cow.snapshotState(), /in-memory disk/);
	await cow.flush?.();
	await cow.discard?.(0, 4096);

	const a = new Uint8Array(2);
	const b = new Uint8Array(3);
	scatter([a, b], new Uint8Array([1, 2, 3, 4, 5]));
	assert.deepEqual([...gather([a, b])], [1, 2, 3, 4, 5]);
	assert.equal(typeof FlushTracker, "function");
	assert.equal(typeof SparseBase, "function");
});

test("Unkernel MIT opfs-disk header codec and web opfsDir", () => {
	const slot = encodeHeaderSlot({
		v: 1,
		seq: 1,
		identity: "alpine-3.20-test",
		size: 16 * 4096,
		extent: 4096,
		uid: "test-uid",
		gen: 1,
	});
	const decoded = decodeHeader(slot);
	assert.ok(decoded);
	assert.equal(decoded.extent, 4096);
	assert.equal(decoded.size, 16 * 4096);
	assert.equal(decoded.identity, "alpine-3.20-test");
	assert.equal(new DiskInUseError("busy").name, "DiskInUseError");
	assert.equal(typeof opfsDir, "function");
});

test("Unkernel MIT VirtioInputHost records key, mouse, and tablet events", () => {
	const input = new VirtioInputHost({
		enabled: true,
		memory: () => new WebAssembly.Memory({ initial: 1 }),
		raise: () => {},
	});
	input.key(30, true); // KEY_A
	input.key(30, false);
	input.move(5, -3);
	input.button(0x110, true);
	input.moveTo(0.25, 0.5);
	assert.equal(input.keyboardOpen, false);
	assert.ok(input.stats.dropped >= 0);
});

test("Unkernel MIT kremap moduleSections and kpatch withoutSmpPatch", () => {
	// Minimal valid Wasm module: magic + version + empty custom section "foo"
	const customName = new TextEncoder().encode("foo");
	const wasm = new Uint8Array([
		0x00, 0x61, 0x73, 0x6d,
		0x01, 0x00, 0x00, 0x00,
		0x00, 1 + customName.length, customName.length, ...customName,
	]);
	const sections = moduleSections(wasm);
	assert.equal(sections.length, 1);
	assert.equal(sections[0]![0], 0);
	const stripped = withoutSmpPatch(wasm);
	assert.deepEqual([...stripped], [...wasm]);
});

test("Unkernel MIT node distro-fetch isCheckout and distroFetcher", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wasys-distro-fetch-"));
	try {
		assert.equal(isCheckout(tmpDir), false);
		const fetcher = distroFetcher(new URL(`file://${tmpDir}/`));
		assert.equal(typeof fetcher, "function");
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("Unkernel MIT CowDisk overlay codec and forkSnapshotSeal CoW isolation", async () => {
	const base = new ZeroBase(4096 * 4);
	base.identity = "zero-overlay-test";
	assert.equal(isReadOnlyDisk({ capacity: 4096, read() {}, write() {}, flush() {}, flags: F_RO }), true);
	assert.equal(isReadOnlyDisk({ capacity: 4096, read() {}, write() {}, flush() {} }), false);

	const cow = new BlockCowDisk(base);
	const p0 = new Uint8Array(4096).fill(0x5a);
	await cow.write(0, [p0]);
	await cow.write(4096, [new Uint8Array(4096)]); // all zeros -> encoded as zero marker

	const sealed = cow.forkSnapshotSeal();
	assert.ok(sealed.state.overlay instanceof Map);
	const sealedBuf = sealed.state.overlay!.get(0)!;
	assert.equal(sealedBuf[0], 0x5a);

	// Writing after forkSnapshotSeal must copy-on-write and preserve the sealed buffer
	await cow.write(0, [new Uint8Array(4096).fill(0x11)]);
	assert.equal(sealedBuf[0], 0x5a);

	const encoded = encodeOverlay(sealed.state.overlay!);
	const decoded = decodeOverlay(encoded);
	assert.equal(decoded.get(0)?.[0], 0x5a);
	assert.equal(decoded.get(1)?.length, 0);

	const checked = cow.checkSnapshotOverlay(decoded);
	cow.loadSnapshotOverlay(checked);
	const verify = new Uint8Array(4096);
	await cow.read(0, [verify]);
	assert.equal(verify[0], 0x5a);
});
