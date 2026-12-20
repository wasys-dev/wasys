// SPDX-License-Identifier: MIT
// Compatibility tests for the unkernel-shaped disk surfaces real consumers
// build on (pithings/unkernel issue 63: Jovial, unkernel-node-red):
//
// - Jovial passes upstream unkernel objects into `createKernel({ distro,
//   disks })`: `new CowDisk(diskBase)` over a `DiskBase`-shaped chunked image
//   base (`{ size, identity, read(off, len) }`) and `distro: new BaseDisk(...)`
//   (an upstream `BlockDevice` with `size` + views-array `read(off, views)`).
// - unkernel-node-red restores upstream-shaped data disks and relies on the
//   same runtime adaptation path.
//
// These exercise the pure-MIT adapter layer without a kernel or runtime:
// CowDisk's DiskBase acceptance and adaptDiskToBlockDeviceStorage's
// unkernel BlockDevice / DiskBase branches.
//
//   node --test test/unkernel-consumer-compat.test.ts
import test from "node:test";
import assert from "node:assert/strict";

import { CowDisk } from "../src/core/disk.ts";
import { BaseDisk, SparseBase, ZeroBase, gather, scatter, type DiskBase } from "../src/core/block.ts";
import { adaptDiskToBlockDeviceStorage } from "../src/core/runtime-adapter.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Jovial-style DiskBase: `{ size, identity, read(off, len) }` over sparse 4 KiB blocks. */
class ChunkedImageBase implements DiskBase {
	readonly size: number;
	readonly identity = "chunked:test";
	readonly blocks: Map<number, Uint8Array>;
	constructor(size: number, blocks: Map<number, Uint8Array>) {
		this.size = size;
		this.blocks = blocks;
	}
	read(off: number, len: number): Uint8Array {
		const out = new Uint8Array(len);
		const b0 = Math.floor(off / 4096), b1 = Math.floor((off + len - 1) / 4096);
		for (let b = b0; b <= b1; b++) {
			const blk = this.blocks.get(b);
			if (!blk || !blk.length) continue;
			const s = Math.max(off, b * 4096), e = Math.min(off + len, (b + 1) * 4096);
			out.set(blk.subarray(s - b * 4096, e - b * 4096), s - off);
		}
		return out;
	}
}

test("CowDisk accepts an unkernel DiskBase-shaped base (Jovial-style chunked image)", async () => {
	const blocks = new Map<number, Uint8Array>([
		[0, enc.encode("boot-sector-data")],
		[2, enc.encode("superblock@4096*2")],
	]);
	const cow = new CowDisk(new ChunkedImageBase(4096 * 4, blocks));
	assert.equal(cow.sizeBytes, 4096 * 4);
	assert.equal(cow.sectorSize, 512);

	assert.equal(dec.decode(await cow.read(0, 16)), "boot-sector-data");
	assert.equal(dec.decode(await cow.read(2 * 4096, 17)), "superblock@4096*2");

	// A miss reads as zeros, not garbage from an unadapted base.
	assert.deepEqual([...(await cow.read(4096, 8))], [0, 0, 0, 0, 0, 0, 0, 0]);

	// Overlay writes still work on top of the DiskBase.
	await cow.write(4096, enc.encode("overlaid"));
	assert.equal(dec.decode(await cow.read(4096, 8)), "overlaid");
	// And the base is still visible past the overlay.
	assert.equal(dec.decode((await cow.read(0, 16)).slice(0, 5)), "boot-");
});

test("CowDisk accepts unkernel ZeroBase and SparseBase bases", async () => {
	const zero = new CowDisk(new ZeroBase(8192));
	assert.equal(zero.sizeBytes, 8192);
	assert.deepEqual([...(await zero.read(0, 8))], [0, 0, 0, 0, 0, 0, 0, 0]);
	await zero.write(512, Uint8Array.of(1, 2, 3));
	assert.deepEqual([...(await zero.read(512, 3))], [1, 2, 3]);

	const sparse = new CowDisk(new SparseBase(4096 * 2, new Map([[1, enc.encode("kwblk")]])));
	assert.equal(sparse.sizeBytes, 4096 * 2);
	assert.equal(dec.decode(await sparse.read(4096, 5)), "kwblk");
});

test("adaptDiskToBlockDeviceStorage adapts an upstream BaseDisk distro (views read)", async () => {
	const upstreamDisk = new BaseDisk(new ChunkedImageBase(4096 * 2, new Map([[0, enc.encode("distro!")]])));
	const storage = adaptDiskToBlockDeviceStorage(upstreamDisk);
	assert.equal(storage.capacity, 4096 * 2);

	const target = new Uint8Array(8);
	assert.equal(await storage.read(0, target), 8);
	assert.equal(dec.decode(target.subarray(0, 7)), "distro!");
	// BaseDisk is read-only (readOnly + F_RO): no write path is exposed.
	assert.equal(storage.write, undefined);
});

test("adaptDiskToBlockDeviceStorage serves writes through views on a writable unkernel BlockDevice", async () => {
	// An unkernel BlockDevice shape built with the upstream scatter/gather helpers:
	// in-memory disk with flags, write and flush (like a writable CowDisk).
	const mem = new Uint8Array(512);
	const disk = {
		size: 512,
		flags: 2 /* F_FLUSH */,
		read(off: number, views: Uint8Array[]): void {
			scatter(views, mem.subarray(off, off + views.reduce((n, v) => n + v.length, 0)));
		},
		write(off: number, views: Uint8Array[]): void {
			mem.set(gather(views), off);
		},
		flush(): void {},
	};
	const storage = adaptDiskToBlockDeviceStorage(disk);
	assert.equal(storage.capacity, 512);
	assert.equal(typeof storage.write, "function");

	const probe = new Uint8Array(4);
	await storage.read(0, probe);
	assert.deepEqual([...probe], [0, 0, 0, 0]);
	await storage.write!(16, enc.encode("WROTE"));
	await storage.read(16, probe);
	assert.equal(dec.decode(probe), "WROT");
});

test("adaptDiskToBlockDeviceStorage adapts a plain DiskBase (length-based read, read-only)", async () => {
	const storage = adaptDiskToBlockDeviceStorage(new ChunkedImageBase(4096, new Map([[0, enc.encode("plainbase")]])));
	assert.equal(storage.capacity, 4096);
	const target = new Uint8Array(9);
	assert.equal(await storage.read(0, target), 9);
	assert.equal(dec.decode(target), "plainbase");
	assert.equal(storage.write, undefined);
});

test("adaptDiskToBlockDeviceStorage clamps at capacity and keeps wasys devices working", async () => {
	const upstream = adaptDiskToBlockDeviceStorage(new ZeroBase(16));
	assert.equal(await upstream.read(10, new Uint8Array(16)), 6);
	assert.equal(await upstream.read(16, new Uint8Array(4)), 0);

	// The pre-existing wasys BlockDevice branch must be untouched by the new ones.
	const wasysStorage = adaptDiskToBlockDeviceStorage({
		sectorSize: 512,
		sizeBytes: 32,
		read: (offset: number, length: number) => new Uint8Array(length).fill(7),
	});
	const out = new Uint8Array(4);
	await wasysStorage.read(0, out);
	assert.deepEqual([...out], [7, 7, 7, 7]);

	// And the runtime's own storage shape is still wrapped with its capacity kept.
	const native = { capacity: 64, read: async () => 64 };
	const nativeStorage = adaptDiskToBlockDeviceStorage(native);
	assert.equal(nativeStorage.capacity, 64);
});

test("undocker and FinalCommander can read the feature report before boot", async () => {
	for (const { checkSupport } of [await import("../src/unkernel-web.ts"), await import("../src/unkernel-node.ts")]) {
		const report = await checkSupport();
		assert.equal(report.ok, report.problems.length === 0);
		assert.equal(typeof report.problems.join(", "), "string");
		assert.equal(report.bigint, typeof BigInt === "function");
		assert.equal(report.jspi, typeof WebAssembly.Suspending === "function" && typeof WebAssembly.promising === "function");
	}
});
