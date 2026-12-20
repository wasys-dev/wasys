// SPDX-License-Identifier: MIT
// Compatibility tests for the wasys unkernel-compatible console output
// backlog, block layer (CowDisk overlay with a store, kwsparse, zero
// scans, snapshots, HttpBase ranges) and kernel patches (kpatch byte
// format, kremap section/function length fixes), mirroring scenarios of
// the upstream unkernel test suite (test/output.test.ts, test/block.test.ts,
// test/kpatch.test.ts) that the existing wasys suites do not cover.
//
//   node --test test/unkernel-output-block-kpatch-compat.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";

import {
	applyKernelPatch,
	applyRemap,
	decodeKwsparse,
	encodeKwsparse,
	decodeSnapshot,
	encodeSnapshot,
	isZeroBlock,
	isZeroBytes,
	kernelPatchInfo,
	readDistroHeader,
	readKwsparse,
	restoreSnapshotMemory,
	snapshotDiskMismatch,
	walkBody,
	type DiskSnapshotState,
	type OverlayStore,
	type StoreIndex,
} from "../src/core/index.ts";
// ConsoleOutput is part of the unkernel internals surface wasys re-exports
// around (ANSI, ConsoleRouter, KSTAMP); the backlog itself is not re-exported.
import {
	ConsoleOutput,
	CowDisk,
	HttpBase,
	SparseBase,
	ZeroBase,
} from "@wasys-dev/unkernel/core/internals";

const B = 4096;
const fill = (v: number, n = B) => new Uint8Array(n).fill(v);
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// output: the console backlog
// ---------------------------------------------------------------------------

test("output: the backlog keeps the last MiB of output in order, and copies small chunks into blocks", async () => {
	const out = new ConsoleOutput();
	let heard = 0;
	out.listen(() => heard++);
	// 2 MiB in small chunks (the console's are mostly a byte or two), with a larger one now and then.
	const all = new Uint8Array(2 << 20);
	for (let i = 0; i < all.length; i++) all[i] = i * 7 + (i >> 8);
	let emitted = 0;
	for (let at = 0; at < all.length; emitted++) {
		const n = emitted % 1000 === 999 ? 1500 : 1 + (emitted % 127);
		out.emit(all.slice(at, at + n));
		at += n;
	}
	assert.equal(heard, emitted, "listeners get every chunk");
	const stream = out.stream;
	out.close();
	const chunks: Uint8Array[] = [];
	for await (const c of stream) chunks.push(c);
	const kept = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
	chunks.reduce((at, c) => (kept.set(c, at), at + c.length), 0);
	assert.ok(kept.length > (1 << 20) - 4096 && kept.length <= 1 << 20, `${kept.length} bytes kept`);
	assert.deepEqual(kept, all.subarray(all.length - kept.length), "the end of the output, in order");
	// A chunk costs some 230 bytes of heap besides its bytes, and a first read of many is slow.
	assert.ok(chunks.length < 1000, `${chunks.length} chunks for ${kept.length} bytes`);
});

// ---------------------------------------------------------------------------
// block: CowDisk with a fake store
// ---------------------------------------------------------------------------

function deferred<T = void>() {
	let resolve!: (v: T) => void, reject!: (e: unknown) => void;
	const promise = new Promise<T>((r, j) => {
		resolve = r;
		reject = j;
	});
	return { promise, resolve, reject };
}

/** The OverlayStore interface in memory. Saves and reads can be held, and saves can fail. */
class FakeStore implements OverlayStore {
	blocks: Map<number, Uint8Array>;
	holdSaves = false;
	holdReads = false;
	failNext = 0;
	saves: Array<() => void> = [];
	reads: Array<() => void> = [];
	log: Array<[string, ...number[][]]> = [];
	gen = 0;
	uid = "fake-uid";

	constructor(blocks = new Map<number, Uint8Array>()) {
		this.blocks = blocks;
	}

	async open(): Promise<StoreIndex> {
		return { keys: new Set(this.blocks.keys()), initialized: true, gen: this.gen, uid: this.uid };
	}

	getBlocks(list: number[]): Promise<Map<number, Uint8Array>> {
		this.log.push(["get", list.slice()]);
		const run = () => new Map(list.filter((b) => this.blocks.has(b)).map((b) => [b, this.blocks.get(b)!.slice()]));
		if (!this.holdReads) return Promise.resolve(run());
		const d = deferred<Map<number, Uint8Array>>();
		this.reads.push(() => d.resolve(run()));
		return d.promise;
	}

	save(puts: Array<[number, Uint8Array]>, dels: number[], meta?: { gen: number }): Promise<void> {
		this.log.push(["save", puts.map(([b]) => b), dels.slice()]);
		const commit = () => {
			if (this.failNext) {
				this.failNext--;
				throw Object.assign(new Error("simulated failure"), { name: "QuotaExceededError" });
			}
			for (const [b, v] of puts) this.blocks.set(b, v.slice());
			for (const b of dels) this.blocks.delete(b);
			if (meta) this.gen = meta.gen;
		};
		if (!this.holdSaves) return Promise.resolve().then(commit);
		const d = deferred();
		this.saves.push(() => {
			try {
				commit();
				d.resolve();
			} catch (e) {
				d.reject(e);
			}
		});
		return d.promise;
	}

	async clear(): Promise<void> {
		this.blocks.clear();
	}

	releaseSave(): void {
		this.saves.shift()!();
	}

	releaseRead(): void {
		this.reads.shift()!();
	}
}

const rd = async (d: { read(off: number, v: Uint8Array[]): unknown }, off: number, len: number) => {
	const v = new Uint8Array(len);
	await d.read(off, [v]);
	return v;
};
const wr = (d: { write(off: number, v: Uint8Array[]): unknown }, off: number, data: Uint8Array) => d.write(off, [data]);

async function openDisk(stored: Record<number, Uint8Array> = {}, base = new ZeroBase(64 * B) as any) {
	const store = new FakeStore(new Map(Object.entries(stored).map(([b, v]) => [Number(b), v])));
	const d = await new CowDisk(base, { store, log: () => {} } as never).open();
	return { d, store };
}

test("block: a failed save puts the blocks back into the dirty set and fails the flush", async () => {
	const { d, store } = await openDisk();
	await wr(d, 2 * B, fill(7));
	store.failNext = 1;
	await assert.rejects(d.flush() as Promise<unknown>, /simulated/);
	assert.ok(d.dirty.has(2), "re-dirtied");
	assert.deepEqual(await rd(d, 2 * B, B), fill(7));
	assert.equal(store.blocks.size, 0);
	await d.flush();
	assert.deepEqual(store.blocks.get(2), fill(7));
	assert.equal(d.dirty.size, 0);
	assert.equal(d.mem.size, 0, "saved blocks leave memory");
	assert.deepEqual(await rd(d, 2 * B, B), fill(7), "read back from the store");
});

test("block: a full write during a pending read-modify-write fetch wins over the stale fetch", async () => {
	const { d, store } = await openDisk({ 5: fill(1) });
	store.holdReads = true;
	const p1 = wr(d, 5 * B, fill(2, 512)); // partial: needs block 5 from the store
	assert.ok(p1 instanceof Promise);
	const p2 = wr(d, 5 * B, fill(3)); // full write while the fetch is pending
	assert.ok(p2 instanceof Promise, "waits for the earlier write to the block");
	await tick();
	store.releaseRead();
	await Promise.all([p1, p2]);
	assert.deepEqual(await rd(d, 5 * B, B), fill(3));
	await d.flush();
	assert.deepEqual(store.blocks.get(5), fill(3));
});

test("block: a partial write of a stored block not in memory is a read-modify-write; the zero base needs no store read", async () => {
	const { d, store } = await openDisk({ 9: fill(0xaa) });
	await wr(d, 9 * B + 100, fill(0x55, 200));
	const want = fill(0xaa);
	want.fill(0x55, 100, 300);
	assert.deepEqual(await rd(d, 9 * B, B), want);
	await d.flush();
	assert.deepEqual(store.blocks.get(9), want);
	const reads = store.log.filter((l) => l[0] === "get").length;
	await wr(d, 20 * B + 10, fill(9, 10));
	assert.equal(store.log.filter((l) => l[0] === "get").length, reads, "no store read over the zero base");
	const z = new Uint8Array(B);
	z.fill(9, 10, 20);
	assert.deepEqual(await rd(d, 20 * B, B), z);
});

test("block: reads combine memory, the store (one batched request) and the base; unaligned across blocks", async () => {
	const base = new SparseBase(64 * B, new Map([[3, fill(0x33)], [4, fill(0x44)]]));
	const { d, store } = await openDisk({ 1: fill(0x11), 2: fill(0x22) }, base);
	await wr(d, 0, fill(0x10));
	const out = await rd(d, 0, 5 * B);
	for (const [i, v] of [0x10, 0x11, 0x22, 0x33, 0x44].entries()) assert.deepEqual(out.subarray(i * B, (i + 1) * B), fill(v));
	assert.deepEqual(store.log.filter((l) => l[0] === "get"), [["get", [1, 2]]]);
	assert.deepEqual(await rd(d, 2 * B + 4000, 200), Uint8Array.from({ length: 200 }, (_, i) => (i < 96 ? 0x22 : 0x33)));
});

test("block: readahead of a block-by-block scan takes a few store reads and leaves nothing behind", async () => {
	const stored: Record<number, Uint8Array> = {};
	for (let b = 100; b < 356; b++) stored[b] = fill(b & 0xff);
	const { d, store } = await openDisk(stored, new ZeroBase(1024 * B));
	for (let b = 100; b < 356; b++) assert.deepEqual(await rd(d, b * B, B), fill(b & 0xff), `block ${b}`);
	const gets = store.log.filter((l) => l[0] === "get").length;
	assert.ok(gets <= 8, `${gets} store reads for 256 sequential blocks`);
	assert.equal(d.ahead.size, 0, "consumed by the reads");
	assert.equal(d.mem.size, 0, "readahead does not fill the write overlay");
});

test("block: discard deletes records on a zero base; over a non-zero base it stores an empty record", async () => {
	const { d, store } = await openDisk({ 1: fill(1), 2: fill(2), 3: fill(3), 4: fill(4) });
	await d.discard(1 * B, 2 * B); // blocks 1, 2
	await d.writeZeroes(3 * B + 100, B - 100); // tail of block 3: partial, stays a record
	assert.deepEqual(await rd(d, B, 2 * B), new Uint8Array(2 * B));
	await d.flush();
	assert.deepEqual([...store.blocks.keys()].sort(), [3, 4]);
	assert.deepEqual([...d.stored].sort(), [3, 4]);
	const b3 = fill(3);
	b3.fill(0, 100);
	assert.deepEqual(store.blocks.get(3), b3);
	await d.discard(30 * B, 4 * B);
	assert.equal(d.dirty.size, 0, "discarding a block never written stores nothing");

	const sparse = new SparseBase(16 * B, new Map([[1, fill(9)]]));
	const { d: d2, store: s2 } = await openDisk({}, sparse);
	await d2.discard(B, B);
	await d2.flush();
	assert.equal(s2.blocks.get(1)!.length, 0);
	assert.deepEqual(await rd(d2, B, B), new Uint8Array(B));
});

test("block: discard of a block whose save is in flight still deletes it", async () => {
	const { d, store } = await openDisk();
	await wr(d, 6 * B, fill(6));
	store.holdSaves = true;
	const f1 = d.flush();
	await tick();
	await d.discard(6 * B, B);
	const f2 = d.flush();
	store.releaseSave();
	await f1;
	await tick();
	store.releaseSave();
	await f2;
	assert.equal(store.blocks.has(6), false);
	assert.deepEqual(await rd(d, 6 * B, B), new Uint8Array(B));
});

test("block: flushes are chained — an empty flush waits for the save in flight; whenFlushed only for a later flush", async () => {
	const { d, store } = await openDisk();
	await wr(d, 0, fill(1));
	store.holdSaves = true;
	let f1done = false, f2done = false;
	const f1 = (d.flush() as Promise<unknown>).then(() => { f1done = true; });
	await tick();
	const f2 = d.flush();
	assert.ok(f2 instanceof Promise, "not synchronous while a save is pending");
	void (f2 as Promise<unknown>).then(() => { f2done = true; });
	await tick();
	assert.equal(f2done, false);
	store.releaseSave();
	await f1;
	await f2;
	assert.ok(f1done && f2done);

	const { d: d3, store: s3 } = await openDisk();
	await wr(d3, 0, fill(1));
	s3.holdSaves = true;
	const g1 = d3.flush();
	const mark = d3.flushSeq;
	let synced = false;
	d3.whenFlushed(mark).then(() => { synced = true; });
	await tick();
	s3.releaseSave();
	await g1;
	await tick();
	assert.equal(synced, false, "the flush in flight at the mark does not count");
	await d3.flush();
	await tick();
	assert.equal(synced, true);
});

test("block: a block written during its save keeps the newer data (frozen buffers)", async () => {
	const { d, store } = await openDisk();
	await wr(d, 0, fill(1));
	store.holdSaves = true;
	const f1 = d.flush();
	await tick();
	await wr(d, 10, fill(2, 10)); // partial write into the block being saved
	store.releaseSave();
	await f1;
	assert.deepEqual(store.blocks.get(0), fill(1), "the save got the old content");
	assert.ok(d.mem.has(0) && d.dirty.has(0), "the newer content stays in memory, dirty");
	const want = fill(1);
	want.fill(2, 10, 20);
	assert.deepEqual(await rd(d, 0, B), want);
	store.holdSaves = false;
	await d.flush();
	assert.deepEqual(store.blocks.get(0), want);
	assert.equal(d.mem.size, 0);
});

test("block: without a store the overlay stays in memory; export gives kwsparse without saving", async () => {
	const d = new CowDisk(new ZeroBase(8 * B));
	await wr(d, B, fill(4));
	assert.equal(d.flush(), undefined);
	assert.deepEqual(await rd(d, B, B), fill(4));
	await d.discard(B, B);
	assert.equal(d.mem.size, 0);
	assert.equal(d.persistent, false);

	const { d: d2, store } = await openDisk({ 1: fill(1), 2: fill(2) });
	await wr(d2, 3 * B, fill(3));
	await d2.discard(2 * B, B);
	const { parts, blocks } = await d2.exportParts();
	assert.equal(blocks, 2);
	const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
	const img = decodeKwsparse(bytes);
	assert.deepEqual(img.indices, [1, 3]);
	assert.deepEqual(img.block(0), fill(1));
	assert.deepEqual(img.block(1), fill(3));
	assert.equal(store.blocks.size, 2, "export does not save");
});

test("block: zero blocks scan only their own bytes; a span outside the view is refused", () => {
	for (const [length, offset] of [[31, 1], [512, 4], [4096, 4], [65536, 4]] as const) {
		const buffer = new SharedArrayBuffer(length + offset + 4);
		const b = new Uint8Array(buffer, offset, length);
		new Uint8Array(buffer)[offset + length] = 0xff;
		assert.equal(isZeroBlock(b), true);
		for (const index of [0, Math.floor(length / 2), length - 1]) {
			b[index] = 0x80;
			assert.equal(isZeroBlock(b), false);
			b[index] = 0;
		}
		assert.equal(isZeroBlock(b), true);
	}
	const big = new Uint8Array(new ArrayBuffer(8192), 0, 4096);
	assert.equal(isZeroBytes(big, 0, 4096), true);
	for (const [offset, length] of [[0, 4100], [4, 4096], [-4, 4096], [0, -4], [0.5, 64]])
		assert.throws(() => isZeroBytes(big, offset!, length!), RangeError);
});

test("block: restoreSnapshotMemory copies nonzero chunks and clears stale destination bytes", () => {
	const chunk = 65536;
	const src = new Uint8Array(new ArrayBuffer(3 * chunk + 4), 4);
	const dst = new Uint8Array(src.length).fill(7);
	src[2 * chunk - 1] = 0x80;
	restoreSnapshotMemory(dst, src);
	assert.deepEqual(dst, src);
});

test("block: kwsparse round trip (zero blocks dropped, gzip, validation)", async () => {
	const rnd = (seed: number) => Uint8Array.from({ length: B }, (_, i) => (i * 31 + seed * 7) & 255);
	const blocks: Array<[number, Uint8Array]> = [[7, rnd(7)], [0, rnd(0)], [1000, rnd(3)], [5, new Uint8Array(B)]];
	const raw = encodeKwsparse({ size: 4096 * B, blocks });
	assert.equal(new TextDecoder().decode(raw.subarray(0, 8)), "KWSPARS1");
	const img = decodeKwsparse(raw);
	assert.equal(img.size, 4096 * B);
	assert.equal(img.blockSize, B);
	assert.deepEqual(img.indices, [0, 7, 1000]);
	assert.deepEqual(img.block(2), rnd(3));
	const img2 = await readKwsparse(gzipSync(raw));
	assert.deepEqual(img2.indices, img.indices);
	assert.deepEqual(img2.data, img.data);
	const bad = raw.slice();
	bad[0] = 0;
	assert.throws(() => decodeKwsparse(bad), /magic/);
	assert.throws(() => decodeKwsparse(raw.subarray(0, raw.length - 1)), /expected/);
	const oversized = raw.slice();
	new DataView(oversized.buffer).setBigUint64(8, (1n << 53n) + 1n, true);
	assert.throws(() => decodeKwsparse(oversized), /image size/);
	assert.throws(() => encodeKwsparse({ size: -1, blocks: [] }), /image size/);
	assert.throws(() => encodeKwsparse({ size: B, blockSize: 2 ** 32 + B, blocks: [] }), /block size/);
	assert.throws(() => encodeKwsparse({ size: 2 * B, blocks: [[5, rnd(1)]] }), /bad block index/);
	const base = SparseBase.fromKwsparse(img);
	assert.deepEqual(base.read(7 * B, B), rnd(7));
	assert.deepEqual(base.read(6 * B, B), new Uint8Array(B));
});

// ---------------------------------------------------------------------------
// block: machine snapshots, the disk side
// ---------------------------------------------------------------------------

test("block: a CowDisk's write generation starts with the first write after open and after each seal, and is saved with the blocks", async () => {
	const store = new FakeStore();
	store.gen = 4;
	const d = await new CowDisk(new ZeroBase(64 * B), { store, log: () => {} } as never).open();
	assert.equal(d.snapshotState().gen, 4, "the stored generation");
	assert.match(d.snapshotState().identity, /uid=fake-uid/);
	await wr(d, 0, fill(1));
	await wr(d, B, fill(2));
	assert.equal(d.snapshotState().gen, 5, "one new generation per session, not per write");
	assert.equal(store.gen, 4, "not saved before a flush");
	await d.flush();
	assert.equal(store.gen, 5, "saved in the same transaction as the blocks");
	const { state, done } = d.snapshotSeal();
	await done;
	assert.equal(state.gen, 5);
	await wr(d, 0, fill(3));
	assert.equal(d.snapshotState().gen, 6, "the first write after a seal");
	await d.flush();
	assert.equal(store.gen, 6);

	const d2 = await new CowDisk(new ZeroBase(64 * B), { store, log: () => {} } as never).open();
	assert.equal(snapshotDiskMismatch([d.snapshotState()], [d2]), null);
	await wr(d2, 0, fill(4));
	assert.match(snapshotDiskMismatch([d.snapshotState()], [d2]) ?? "", /written after the snapshot \(generation 7, the snapshot has 6\)/);
});

test("block: a seal saves exactly the blocks written before it, even while the guest writes on", async () => {
	const { d, store } = await openDisk();
	await wr(d, 1 * B, fill(0xa1));
	store.holdSaves = true;
	const { state, done } = d.snapshotSeal();
	assert.equal(state.gen, 1);
	// The guest runs on while the seal's save is held.
	await wr(d, 1 * B, fill(0xb1));
	await wr(d, 2 * B, fill(0xb2));
	const fl = d.flush(); // chained after the seal's save
	await tick();
	assert.equal(store.saves.length, 1, "the flush waits for the seal");
	store.releaseSave();
	await done;
	assert.deepEqual(store.blocks.get(1), fill(0xa1), "the seal's content, not the later write");
	assert.equal(store.blocks.has(2), false);
	assert.equal(store.gen, 1);
	await tick();
	store.releaseSave();
	await fl;
	assert.deepEqual(store.blocks.get(1), fill(0xb1));
	assert.deepEqual(store.blocks.get(2), fill(0xb2));
	assert.equal(store.gen, 2);
	assert.deepEqual(await rd(d, 1 * B, B), fill(0xb1));
});

test("block: a failed seal fails, and its blocks are saved by the next flush; a store-less disk only snapshots unwritten", async () => {
	const { d, store } = await openDisk();
	await wr(d, 3 * B, fill(9));
	store.failNext = 1;
	await assert.rejects(d.snapshotSeal().done, /simulated failure/);
	await d.flush();
	assert.deepEqual(store.blocks.get(3), fill(9));

	const base = Object.assign(new ZeroBase(8 * B), { identity: "img v1" });
	const mem = new CowDisk(base);
	assert.deepEqual(mem.snapshotState(), { name: "img v1", identity: "base img v1", gen: 0 });
	assert.equal(snapshotDiskMismatch([mem.snapshotState()], [new CowDisk(base)]), null);
	await wr(mem, 0, fill(1));
	assert.throws(() => mem.snapshotState(), /keeps its writes in memory only/);
	assert.throws(() => mem.snapshotSeal(), /keeps its writes in memory only/);
	assert.throws(() => new CowDisk(new ZeroBase(8 * B)).snapshotState(), /no identity/);
});

test("block: a fork shares the frozen blocks; a write copies only its block, in the source and in each fork", async () => {
	const base = Object.assign(new SparseBase(4 * B, new Map([[1, fill(1)]])), { identity: "base v1" });
	const source = new CowDisk(base);
	await wr(source, 0, fill(7));
	await wr(source, B + 10, Uint8Array.of(9));
	const { state } = source.forkSnapshotSeal();
	const overlay = state.overlay!;
	assert.deepEqual([...overlay.keys()], [0, 1]);
	// No data was copied: the snapshot holds the source's own buffers.
	assert.equal(overlay.get(0), source.mem.get(0));
	// The source writes on; the snapshot keeps the content at the seal.
	await wr(source, 10, Uint8Array.of(42));
	assert.notEqual(source.mem.get(0), overlay.get(0));
	assert.equal(overlay.get(0)![10], 7);
	const forkOf = (src: CowDisk, o: ReadonlyMap<number, Uint8Array>) => {
		const d2 = new CowDisk(src.base);
		d2.loadSnapshotOverlay(d2.checkSnapshotOverlay(o));
		return d2;
	};
	const first = forkOf(source, overlay), second = forkOf(source, overlay);
	assert.equal(first.mem.get(1), overlay.get(1));
	assert.equal(second.mem.get(1), overlay.get(1));
	await wr(first, B + 10, Uint8Array.of(5));
	assert.notEqual(first.mem.get(1), overlay.get(1));
	assert.equal(second.mem.get(1), overlay.get(1));
	assert.deepEqual(await rd(first, B + 9, 3), Uint8Array.of(1, 5, 1));
	assert.deepEqual(await rd(second, B + 9, 3), Uint8Array.of(1, 9, 1));
	assert.deepEqual(await rd(second, 10, 1), Uint8Array.of(7));
	assert.deepEqual(await rd(source, 10, 1), Uint8Array.of(42));
	// A posted snapshot (structured clone) has its own buffers and forks the same way.
	const cloned = forkOf(source, structuredClone(overlay));
	assert.notEqual(cloned.mem.get(1), overlay.get(1));
	await wr(cloned, B + 10, Uint8Array.of(6));
	assert.deepEqual(await rd(cloned, B + 9, 3), Uint8Array.of(1, 6, 1));
	assert.deepEqual(await rd(second, B + 9, 3), Uint8Array.of(1, 9, 1));
	assert.throws(() => source.checkSnapshotOverlay(new Map([[4, fill(1)]])), /invalid block/);
	assert.throws(() => source.checkSnapshotOverlay(new Map([[0, new Uint8Array(5)]])), /invalid block/);
});

test("block: snapshotDiskMismatch names the disk that is missing, extra, another one, or written since", () => {
	const disk = (identity: string, gen: number): any => ({
		size: B,
		read: () => {},
		write: () => {},
		snapshotState: (): DiskSnapshotState => ({ name: identity, identity, gen }),
	});
	const saved = [disk("a", 1).snapshotState!(), disk("b", 2).snapshotState!()];
	assert.equal(snapshotDiskMismatch(saved, [disk("a", 1), disk("b", 2)]), null);
	assert.match(snapshotDiskMismatch(saved, [disk("a", 1)])!, /^disk wdb \(b\) is missing/);
	assert.match(snapshotDiskMismatch(saved, [disk("a", 1), disk("b", 2), disk("c", 0)])!, /^disk wdc was not in the snapshot/);
	assert.match(snapshotDiskMismatch(saved, [disk("a", 1), disk("x", 2)])!, /^disk wdb \(x\) is not the disk of the snapshot \(b\)$/);
	const stamped = (stamp: string): any => ({ ...disk("a", 1), snapshotState: () => ({ name: "a", identity: "a", gen: 1, stamp }) });
	assert.match(snapshotDiskMismatch([stamped("t1").snapshotState!()], [stamped("t2")])!, /^disk wda \(a\) was changed by another program/);
	assert.match(snapshotDiskMismatch(saved, [disk("a", 2), disk("b", 2)])!, /^disk wda \(a\) was written after the snapshot/);
	assert.match(snapshotDiskMismatch(saved, [{ size: B, read: () => {}, write: () => {} }, disk("b", 2)])!, /^disk wda cannot be checked/);
});

test("block: a restore loads the overlay into the given disk in place, dropping its own writes, and stays reusable", async () => {
	const logs: string[] = [];
	const disk = new CowDisk(Object.assign(new ZeroBase(4 * B), { identity: "zero v1" }), { log: (m: string) => logs.push(m) } as never);
	await wr(disk, 0, fill(5));
	const { state } = disk.forkSnapshotSeal();
	const overlay = state.overlay!;
	await wr(disk, 0, fill(6));
	await wr(disk, 2 * B, fill(8));
	const mem = disk.mem, log = disk.log;
	disk.loadSnapshotOverlay(disk.checkSnapshotOverlay(overlay));
	assert.equal(disk.mem, mem, "the same block map, so handles to the disk stay current");
	assert.equal(disk.log, log, "its options are kept");
	assert.equal(disk.mem.get(0), overlay.get(0), "the blocks are shared, not copied");
	assert.deepEqual(await rd(disk, 0, B), fill(5));
	assert.deepEqual(await rd(disk, 2 * B, B), fill(0), "a write made after the snapshot is dropped");
	await wr(disk, 3, Uint8Array.of(9));
	assert.deepEqual(overlay.get(0), fill(5), "a write after the restore copies its block");
	disk.loadSnapshotOverlay(disk.checkSnapshotOverlay(overlay));
	assert.deepEqual(await rd(disk, 0, B), fill(5), "the snapshot restores again");
	// A bad overlay is refused before the disk changes.
	await wr(disk, 0, fill(7));
	assert.throws(() => disk.checkSnapshotOverlay(new Map([[0, fill(1)], [9, fill(1)]])), /invalid block/);
	assert.deepEqual(await rd(disk, 0, B), fill(7));
	// An empty overlay leaves the disk as unwritten as a new one, so a plain snapshot works again.
	const empty = new CowDisk(disk.base).forkSnapshotSeal().state.overlay!;
	disk.loadSnapshotOverlay(disk.checkSnapshotOverlay(empty));
	assert.equal(disk.gen, 0);
	assert.doesNotThrow(() => disk.snapshotSeal());
});

test("block: decodeSnapshot refuses an overlay whose records do not match its length", () => {
	const disk = new CowDisk(Object.assign(new ZeroBase(4 * B), { identity: "zero v1" }));
	disk.mem.set(0, fill(3));
	const { state } = disk.forkSnapshotSeal();
	const snap = { version: 1 as const, fingerprint: "test", memory64: false, memory: new Uint8Array(65536), monotonicMs: 0, consoleSize: 0, input: new Uint8Array(), disks: [state], devices: {} };
	const bytes = encodeSnapshot(snap);
	const at = bytes.length - (4 + 8 + B);
	assert.equal(new DataView(bytes.buffer).getUint32(at, true), 1);
	const bad = bytes.slice();
	new DataView(bad.buffer).setUint32(at, 2, true);
	assert.throws(() => decodeSnapshot(bad as never), /truncated snapshot disk overlay/);
	assert.deepEqual(decodeSnapshot(bytes).disks[0]!.overlay!.get(0), fill(3));
});

// ---------------------------------------------------------------------------
// block: HttpBase range validation
// ---------------------------------------------------------------------------

test("block: HttpBase keeps a range only if its Content-Range is the interval it asked for", async (t) => {
	// A 10-byte image (byte i is i + 1) in chunks of 4. `lie` makes the server
	// answer with another interval of the same length and the right total size.
	const img = Uint8Array.from({ length: 10 }, (_, i) => i + 1);
	let lie: string | undefined, short = false, etag: string | undefined = '"disk"';
	const asked: string[] = [];
	t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
		const range = new Headers(init?.headers).get("range")!;
		asked.push(range);
		const [s, e] = /bytes=(\d+)-(\d+)/.exec(range)!.slice(1).map(Number) as [number, number];
		const cr = lie ?? `bytes ${s}-${Math.min(e, img.length - 1)}/${img.length}`;
		const [rs, re] = /(\d+)-(\d+)/.exec(cr)!.slice(1).map(Number) as [number, number];
		const body = img.slice(rs, re + 1 - (short ? 1 : 0));
		return new Response(body, { status: 206, headers: { "content-range": cr, ...(etag && { etag }) } });
	});
	const url = "https://example.invalid/disk";
	const open = (o: Record<string, unknown> = {}) => HttpBase.open(url, { chunkSize: 4, readAhead: false, log: () => {}, ...o } as never);

	lie = "bytes 4-7/10"; // asked for chunk 0
	await assert.rejects(open({ strict: true }), /range 0-3: HTTP 206, Content-Range bytes 4-7\/10/);
	lie = undefined;

	// A body shorter than its Content-Range opens, but chunk 0 is read again.
	short = true;
	const s = await open({ strict: true });
	short = false;
	assert.equal(s.chunks.has(0), false);
	assert.deepEqual(await s.read(0, 4), img.subarray(0, 4));

	// Lazy reads: chunk 0 given for chunk 1 fails the read and is not kept.
	lie = "bytes 0-3/10";
	await assert.rejects(async () => s.read(4, 4), /range 4-7/);
	assert.equal(s.chunks.has(1), false);
	lie = undefined;
	assert.deepEqual(await s.read(4, 4), img.subarray(4, 8));
	// A response without the validator is still taken; the last chunk ends at EOF.
	etag = undefined;
	assert.deepEqual(await s.read(8, 2), img.subarray(8, 10));
	assert.equal(asked.at(-1), "bytes=8-9");

	// Also without strict or a validator: the wrong interval still fails a read.
	const n = await open();
	lie = "bytes 0-3/10";
	await assert.rejects(async () => n.read(4, 4), /range 4-7/);
	lie = undefined;
	assert.deepEqual(await n.read(4, 4), img.subarray(4, 8));

	// The prefetch: a misplaced range is dropped, and the read goes lazily.
	etag = '"disk"';
	lie = "bytes 0-3/10"; // right for open()'s chunk 0, wrong for the prefetch's 4-7
	const p = await open({ prefetch: 8 });
	const t0 = Date.now();
	while (p.pending.size && Date.now() - t0 < 3000) await tick(5);
	lie = undefined;
	assert.equal(p.stats.prefetchState, "failed");
	assert.equal(p.chunks.has(1), false);
	assert.deepEqual(await p.read(4, 4), img.subarray(4, 8));
});

test("block: readDistroHeader — a 136-byte header adds background; the 128-byte one has none", () => {
	const KiB = 1024, MiB = 1024 * KiB;
	const head = (len: number, size: number, prefetch: number, background?: number) => {
		const b = new Uint8Array(256), dv = new DataView(b.buffer);
		b.set(new TextEncoder().encode("KWDISTRO"));
		dv.setUint32(8, 1, true);
		dv.setUint32(12, len, true);
		dv.setBigUint64(16, BigInt(size), true);
		dv.setBigUint64(24, BigInt(prefetch), true);
		b.set(new TextEncoder().encode("debian"), 32);
		b.set(new TextEncoder().encode("debian-13-x"), 64);
		if (background !== undefined) dv.setBigUint64(128, BigInt(background), true);
		return b;
	};
	assert.deepEqual(readDistroHeader(head(128, 72 * MiB, 3 * MiB, 20 * MiB), 72 * MiB),
		{ size: 72 * MiB, prefetch: 3 * MiB, background: 0, distro: "debian", image: "debian-13-x" });
	assert.equal(readDistroHeader(head(136, 72 * MiB, 3 * MiB, 20 * MiB), 72 * MiB)?.background, 20 * MiB);
	assert.equal(readDistroHeader(head(136, 72 * MiB, 3 * MiB, 99 * MiB))?.background, 72 * MiB); // capped at the size
	assert.equal(readDistroHeader(head(136, 72 * MiB, 3 * MiB, 2 * MiB))?.background, 0); // not past the prefetch: none
	assert.equal(readDistroHeader(head(136, 72 * MiB, 3 * MiB, 20 * MiB).subarray(0, 128))?.background, 0);
});

// ---------------------------------------------------------------------------
// kpatch: the byte format and kremap
// ---------------------------------------------------------------------------

test("kpatch: walking immediates — data bounds are half-open and leave index reporting intact", () => {
	const body = Uint8Array.of(
		0,             // No locals.
		0x41, 9, 0x1a, // i32.const 9; drop.
		0x42, 10, 0x1a, // i64.const 10; drop.
		0x41, 20, 0x1a, // i32.const 20; drop.
		0x28, 0, 19,   // i32.load align=0 offset=19.
		0x10, 3,       // call 3.
		0x0b,
	);
	const collect = (bounds?: readonly [number, number]) => {
		const out: [string, number | bigint][] = [];
		walkBody(body, 0, body.length, (kind: string, value: number | bigint) => out.push([kind, value]), bounds);
		return out;
	};
	assert.deepEqual(collect(), [["const32", 9], ["const64", 10], ["const32", 20], ["offset", 19], ["func", 3]]);
	assert.deepEqual(collect([10, 20]), [["const64", 10], ["offset", 19], ["func", 3]]);
});

test("kpatch: zero and literal runs cross control boundaries; corrupt, truncated and padded patches are refused", async () => {
	const base = Uint8Array.of(10, 20, 30, 40, 50, 60, 70, 80);
	const patch = Uint8Array.of(
		0x4b, 0x57, 0x50, 0x31, 0, 8, 9, ...new Uint8Array(64),
		3,             // Three controls, each [add, copy, zigzag seek].
		2, 1, 2,       // Read base[0..2), insert 99, then skip base[2].
		3, 1, 0,       // Read base[3..6) and insert 98.
		2, 0, 0,       // Read base[6..8).
		3, 3, 1, 2, 3, // Three zeros, then three literals.
		1, 0,          // A trailing zero.
		99, 98,
	);
	assert.deepEqual(await applyKernelPatch(base, patch, { verify: false }),
		Uint8Array.of(10, 20, 99, 40, 51, 62, 98, 73, 80));
	const overrun = patch.slice();
	overrun[overrun.length - 4] = 2; // Two trailing zeros where only one fits.
	await assert.rejects(applyKernelPatch(base, overrun, { verify: false }), /corrupt difference bytes/);
	await assert.rejects(applyKernelPatch(base, patch.subarray(0, -1), { verify: false }), /truncated/);
	await assert.rejects(applyKernelPatch(base, Uint8Array.of(...patch, 0), { verify: false }), /padded/);
});

const uleb = (n: number) => {
	const o: number[] = [];
	do {
		let b = n & 0x7f;
		n = Math.floor(n / 128);
		if (n) b |= 0x80;
		o.push(b);
	} while (n);
	return o;
};

/** A custom section (id 0): name, then payload. */
function custom(name: string, payload: Uint8Array): Uint8Array {
	const nm = new TextEncoder().encode(name);
	const body = [...uleb(nm.length), ...nm, ...payload];
	return Uint8Array.from([0, ...uleb(body.length), ...body]);
}
const cat = (...p: Uint8Array[]) => new Uint8Array(Buffer.concat(p));

test("kpatch: remapping adjusts the section and function length fields in both directions", () => {
	const header = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0);
	const tail = custom("tail", Uint8Array.of(1, 2, 3));
	const wasm = (padding: number, callee: number) => {
		const body = Uint8Array.of(0, 0x10, ...uleb(callee), ...new Uint8Array(padding).fill(0x01), 0x0b);
		const code = Uint8Array.of(1, ...uleb(body.length), ...body);
		return cat(header, Uint8Array.of(10, ...uleb(code.length)), code, tail);
	};
	const maps = { globals: new Int32Array(0), types: new Int32Array(0), data: new Float64Array(0) };
	// Cross 127 in the section payload first, then in the function body.
	for (const padding of [121, 123]) {
		const short = wasm(padding, 0), long = wasm(padding, 128);
		assert.deepEqual(applyRemap(short, { ...maps, funcs: Int32Array.of(128) }), long);
		assert.deepEqual(applyRemap(long, { ...maps, funcs: new Int32Array(129) }), short);
	}
});
