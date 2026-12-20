// SPDX-License-Identifier: MIT
// Compatibility tests for the wasys unkernel-compatible 9p server and the
// OPFS disk edges, mirroring scenarios of the upstream unkernel test suite
// (test/9p.test.ts, test/opfs-disk.test.ts) that the existing wasys suites
// do not cover. No kernel: a fake Vsock, an in-memory 9P2000.L client and
// an in-memory OPFS directory play the guest.
//
//   node --test test/unkernel-fs-tty-policy-compat.test.ts
import test from "node:test";
import assert from "node:assert/strict";

import {
	DiskInUseError,
	FsError,
	MemoryFs,
	OpfsDisk,
	OPFS_EXTENT,
	P9FrameAssembler,
	serve9p,
	type Fs,
	type FsFile,
} from "../src/core/index.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const quiet = { log: () => {} };

// ---------------------------------------------------------------------------
// 9p: the 9P2000.L server over MemoryFs with an in-memory client
// ---------------------------------------------------------------------------

const T = {
	statfs: 8, lopen: 12, lcreate: 14, symlink: 16, readlink: 22, getattr: 24, setattr: 26, xattrwalk: 30, readdir: 40, fsync: 50,
	link: 70, mkdir: 72, renameat: 74, unlinkat: 76, version: 100, attach: 104, flush: 108, walk: 110, read: 116, write: 118, clunk: 120, remove: 122,
} as const;
const Rlerror = 7;
const NOFID = 0xffffffff;

class Enc {
	parts: number[] = [];
	u8(v: number) { this.parts.push(v & 0xff); return this; }
	u16(v: number) { return this.u8(v).u8(v >> 8); }
	u32(v: number) { return this.u16(v & 0xffff).u16(v >>> 16); }
	u64(v: number) { return this.u32(v % 2 ** 32).u32(Math.floor(v / 2 ** 32)); }
	str(s: string | Uint8Array) { const b = typeof s === "string" ? enc.encode(s) : s; this.u16(b.length); for (const x of b) this.u8(x); return this; }
	bytes(b: Uint8Array) { for (const x of b) this.u8(x); return this; }
	frame(type: number, tag: number): Uint8Array {
		const n = this.parts.length + 7;
		return Uint8Array.from([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, n >>> 24, type, tag & 0xff, tag >> 8, ...this.parts]);
	}
}

class Dec {
	at = 7;
	dv: DataView;
	readonly b: Uint8Array;
	constructor(b: Uint8Array) {
		this.b = b;
		this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
	}
	u8() { return this.b[this.at++]!; }
	u16() { const v = this.dv.getUint16(this.at, true); this.at += 2; return v; }
	u32() { const v = this.dv.getUint32(this.at, true); this.at += 4; return v; }
	u64() { const v = this.dv.getBigUint64(this.at, true); this.at += 8; return v; }
	str() { const n = this.u16(); const s = dec.decode(this.b.subarray(this.at, this.at + n)); this.at += n; return s; }
	qid() { return { type: this.u8(), version: this.u32(), path: this.u64() }; }
	bytes(n: number) { const s = this.b.slice(this.at, this.at + n); this.at += n; return s; }
}

class P9ClientError extends Error {
	readonly errno: number;
	constructor(errno: number) {
		super(`errno ${errno}`);
		this.errno = errno;
	}
}

/** One connection to the server, as the guest's kernel would use it. */
class Client {
	#w: WritableStreamDefaultWriter<Uint8Array>;
	#pending = new Map<number, (d: Dec) => void>();
	#nextTag = 1;
	nextFid = 1;
	stray: number[] = [];
	readonly conn: { toServer: WritableStream<Uint8Array>; fromServer: ReadableStream<Uint8Array> };

	constructor(conn: { toServer: WritableStream<Uint8Array>; fromServer: ReadableStream<Uint8Array> }) {
		this.conn = conn;
		this.#w = conn.toServer.getWriter();
		void this.#read();
	}

	async #read() {
		const asm = new P9FrameAssembler(1 << 24);
		const r = this.conn.fromServer.getReader();
		for (;;) {
			const { done, value } = await r.read().catch(() => ({ done: true, value: undefined }));
			if (done) break;
			asm.push(value!);
			for (let f = asm.next(); f; f = asm.next()) {
				const tag = f[5]! | (f[6]! << 8);
				const cb = this.#pending.get(tag);
				if (cb) {
					this.#pending.delete(tag);
					cb(new Dec(f));
				} else this.stray.push(tag);
			}
		}
	}

	end() {
		void this.#w.close().catch(() => {});
	}

	send(frame: Uint8Array) {
		void this.#w.write(frame).catch(() => {});
	}

	rpc(type: number, body: Enc = new Enc(), tag = (this.#nextTag++ % 0xfff0) + 1): Promise<Dec> {
		return new Promise((resolve, reject) => {
			this.#pending.set(tag, (d) => {
				if (d.b[4] === Rlerror) reject(new P9ClientError(d.u32()));
				else if (d.b[4] !== type + 1) reject(new Error(`reply type ${d.b[4]} to ${type}`));
				else resolve(d);
			});
			this.send(body.frame(type, tag));
		});
	}

	async version(msize = 1 << 20) {
		const d = await this.rpc(T.version, new Enc().u32(msize).str("9P2000.L"), 0xffff);
		return { msize: d.u32(), version: d.str() };
	}
	async attach(aname: string, fid = 0) {
		return (await this.rpc(T.attach, new Enc().u32(fid).u32(NOFID).str("root").str(aname).u32(0))).qid();
	}
	async walk(fid: number, names: Array<string | Uint8Array>, newfid = this.nextFid++) {
		const e = new Enc().u32(fid).u32(newfid).u16(names.length);
		for (const n of names) e.str(n);
		const d = await this.rpc(T.walk, e);
		const n = d.u16();
		const qids = Array.from({ length: n }, () => d.qid());
		return { fid: newfid, qids };
	}
	async getattr(fid: number) {
		const d = await this.rpc(T.getattr, new Enc().u32(fid).u64(0x7ff));
		d.u64();
		const qid = d.qid();
		const mode = d.u32(), uid = d.u32(), gid = d.u32(), nlink = d.u64();
		d.u64();
		const size = d.u64();
		return { qid, mode, uid, gid, nlink: Number(nlink), size: Number(size) };
	}
	async lopen(fid: number, flags: number) { return (await this.rpc(T.lopen, new Enc().u32(fid).u32(flags))).qid(); }
	async lcreate(fid: number, name: string | Uint8Array, flags = 2, mode = 0o644) { return (await this.rpc(T.lcreate, new Enc().u32(fid).str(name).u32(flags).u32(mode).u32(0))).qid(); }
	async read(fid: number, offset: number, count: number) { const d = await this.rpc(T.read, new Enc().u32(fid).u64(offset).u32(count)); return d.bytes(d.u32()); }
	async write(fid: number, offset: number, data: Uint8Array | string) {
		const b = typeof data === "string" ? enc.encode(data) : data;
		return (await this.rpc(T.write, new Enc().u32(fid).u64(offset).u32(b.length).bytes(b))).u32();
	}
	async clunk(fid: number) { await this.rpc(T.clunk, new Enc().u32(fid)); }
	async remove(fid: number) { await this.rpc(T.remove, new Enc().u32(fid)); }
	async mkdir(dfid: number, name: string) { return (await this.rpc(T.mkdir, new Enc().u32(dfid).str(name).u32(0o755).u32(0))).qid(); }
	async symlink(dfid: number, name: string, target: string) { return (await this.rpc(T.symlink, new Enc().u32(dfid).str(name).str(target).u32(0))).qid(); }
	async readlink(fid: number) { return (await this.rpc(T.readlink, new Enc().u32(fid))).str(); }
	async link(dfid: number, fid: number, name: string) { await this.rpc(T.link, new Enc().u32(dfid).u32(fid).str(name)); }
	async renameat(od: number, on: string, nd: number, nn: string) { await this.rpc(T.renameat, new Enc().u32(od).str(on).u32(nd).str(nn)); }
	async unlinkat(dfid: number, name: string, flags = 0) { await this.rpc(T.unlinkat, new Enc().u32(dfid).str(name).u32(flags)); }
	async truncate(fid: number, size: number) { await this.rpc(T.setattr, new Enc().u32(fid).u32(8).u32(0).u32(0).u32(0).u64(size).u64(0).u64(0).u64(0).u64(0)); }
	async readdir(fid: number, offset = 0, count = 8192) {
		const d = await this.rpc(T.readdir, new Enc().u32(fid).u64(offset).u32(count));
		const end = d.at + 4 + d.u32();
		const out: Array<{ name: string; offset: number; type: number; ino: bigint }> = [];
		while (d.at < end) {
			const qid = d.qid();
			const off = Number(d.u64()), type = d.u8(), name = d.str();
			out.push({ name, offset: off, type, ino: qid.path });
		}
		return out;
	}
	async readdirAll(fid: number, count = 64) {
		const all: string[] = [];
		for (let off = 0; ;) {
			const part = await this.readdir(fid, off, count);
			if (!part.length) return all;
			all.push(...part.map((e) => e.name));
			off = part.at(-1)!.offset;
		}
	}
	async mount(aname: string) {
		await this.version();
		return this.attach(aname);
	}
	async open(path: string, flags = 0) {
		const { fid } = await this.walk(0, path.split("/").filter(Boolean));
		await this.lopen(fid, flags);
		return fid;
	}
}

class FakeVsock {
	guestCid = 3;
	stats = { open: 0, accepted: 0, connected: 0, refused: 0, resets: 0, bytesIn: 0, bytesOut: 0, violations: 0 };
	handler: ((c: any) => void) | undefined;
	closedListener = false;
	conns: Array<{ resets: number; closes: number }> = [];

	listen(port: number, onConnection?: (conn: any) => void): any {
		this.handler = onConnection;
		const self = this;
		return {
			port,
			accept: () => Promise.resolve(null),
			close() { self.closedListener = true; },
			async *[Symbol.asyncIterator]() {},
		};
	}

	connect(): Promise<never> {
		return Promise.reject(new Error("not in this fake"));
	}

	/** A guest connection to the listener: the client's end. */
	open() {
		const c2s = new TransformStream<Uint8Array, Uint8Array>();
		const s2c = new TransformStream<Uint8Array | string, Uint8Array>();
		let resolveClosed!: (how: "closed" | "reset") => void;
		const rec = { resets: 0, closes: 0 };
		this.conns.push(rec);
		const end = (how: "closed" | "reset") => {
			void c2s.writable.abort().catch(() => {});
			void s2c.writable.abort().catch(() => {});
			resolveClosed(how);
		};
		const conn = {
			localPort: 564,
			remotePort: 1000 + this.conns.length,
			readable: c2s.readable,
			writable: s2c.writable,
			close() { rec.closes++; end("closed"); },
			reset() { rec.resets++; end("reset"); },
			closed: new Promise((r) => (resolveClosed = r)),
		};
		this.handler!(conn);
		return { toServer: c2s.writable, fromServer: s2c.readable as ReadableStream<Uint8Array>, rec, conn };
	}
}

function p9setup() {
	const vsock = new FakeVsock();
	const logs: string[] = [];
	const srv = serve9p(vsock as never, (m: string) => logs.push(m));
	const client = () => new Client(vsock.open());
	const mount = async (fs: Fs, opts?: { readOnly?: boolean; timeout?: number }) => {
		const exp = srv.add(fs, opts);
		const c = client();
		await c.mount(exp.name);
		return { c, exp };
	};
	return { vsock, srv, client, mount, logs };
}

/** A file system whose only files are made by `file(path)` (any path but "/" is a file). */
function filesOnly(file: (path: string) => FsFile | Promise<FsFile>, extra: Partial<Fs> = {}): Fs {
	return { getattr: (p) => (p === "/" ? { type: "dir" } : { type: "file", size: 1 }), readdir: () => [], open: (p) => file(p), ...extra } as Fs;
}

const errno = (n: number) => (e: unknown) => e instanceof P9ClientError && e.errno === n;
const O_RDONLY = 0, O_WRONLY = 1, O_RDWR = 2, O_EXCL = 0o200, O_TRUNC = 0o1000;

test("9p: the frame assembler yields whole frames however the stream is cut, a view when within one chunk", () => {
	const a = new Enc().u32(7).str("hi").frame(100, 1), b = new Enc().u64(1).frame(116, 2);
	const all = Uint8Array.from([...a, ...b]);
	const asm = new P9FrameAssembler(1024);
	for (const x of all) asm.push(Uint8Array.of(x));
	assert.deepEqual([...asm.next()!], [...a]);
	assert.deepEqual([...asm.next()!], [...b]);
	assert.equal(asm.next(), undefined);
	const one = new P9FrameAssembler(1024);
	one.push(all);
	const f = one.next()!;
	assert.equal(f.buffer, all.buffer, "a view of the chunk, no copy");
	const bad = new P9FrameAssembler(64);
	bad.push(new Enc().bytes(new Uint8Array(100)).frame(118, 1));
	assert.throws(() => bad.next(), /at most 64/);
});

test("9p: version caps msize, attach by name, walk, getattr, open and read; unknown and other names give ENOENT; a second connection to a bound export gets EBUSY", async () => {
	const { srv, client } = p9setup();
	const exp = srv.add(new MemoryFs({ "hello.txt": "hello\n", dir: { "a.txt": "a" } }));
	const other = srv.add(new MemoryFs());
	const c = client();
	const v = await c.version(1 << 24);
	assert.deepEqual(v, { msize: 128 * 1024, version: "9P2000.L" });
	const root = await c.attach(exp.name);
	assert.equal(root.type, 0x80);
	const w = await c.walk(0, ["dir", "a.txt"]);
	assert.equal(w.qids.length, 2);
	await assert.rejects(c.walk(0, ["nope"]), errno(2));
	const partial = await c.walk(0, ["dir", "nope", "x"]);
	assert.equal(partial.qids.length, 1, "a partial walk returns the qids walked, and no fid");
	await assert.rejects(c.getattr(partial.fid), errno(9));
	const fid = await c.open("hello.txt");
	assert.equal(dec.decode(await c.read(fid, 0, 100)), "hello\n");
	assert.equal(dec.decode(await c.read(fid, 2, 2)), "ll");
	const a = await c.getattr(fid);
	assert.equal(a.size, 6);
	assert.equal(a.mode, 0o100644);
	assert.notEqual(a.qid.version, 0, "a cacheable qid.version");
	await assert.rejects(c.attach(other.name, 51), errno(2), "a later attach naming another file system");
	const c2 = client();
	await c2.version();
	await assert.rejects(c2.attach("missing"), errno(2));
	await assert.rejects(c2.attach(exp.name), errno(16), "one connection per export");
	assert.equal((await c2.attach(other.name)).type, 0x80, "the second connection can take a free export");
	assert.equal(dec.decode(await c.read(fid, 0, 100)), "hello\n", "the first connection is unaffected");
	c.end();
	await tick(5);
	const c3 = client();
	await c3.version();
	await assert.rejects(c3.attach(exp.name), errno(16));
});

test("9p: qid.version changes with the data; qid.path is stable across renames and matches readdir's; a fid follows a rename", async () => {
	const { mount } = p9setup();
	const fs = new MemoryFs({ d: { sub: { "f.txt": "1" } }, "x.txt": "x" });
	const { c } = await mount(fs);
	const f1 = await c.walk(0, ["d", "sub", "f.txt"]);
	const before = await c.getattr(f1.fid);
	fs.writeFile("/d/sub/f.txt", "22");
	const after = await c.getattr(f1.fid);
	assert.notEqual(after.qid.version, before.qid.version);
	assert.equal(after.qid.path, before.qid.path, "the host's write keeps the inode");
	await c.renameat(0, "d", 0, "e");
	const f2 = await c.walk(0, ["e", "sub", "f.txt"]);
	assert.equal((await c.getattr(f2.fid)).qid.path, before.qid.path);
	assert.equal((await c.getattr(f1.fid)).size, 2, "a fid walked before the rename follows it");
	const listed = await c.readdir(await c.open("e/sub"));
	assert.equal(listed.find((e) => e.name === "f.txt")!.ino, before.qid.path, "readdir's inode is getattr's");
	await assert.rejects(c.link(0, f2.fid, "hard"), errno(1), "no hard links");
});

test("9p: an open file keeps working after it is renamed or removed; truncate on the open fid", async () => {
	const { mount } = p9setup();
	const fs = new MemoryFs({ "f.txt": "abc" });
	const { c } = await mount(fs);
	const fid = await c.open("f.txt", O_RDWR);
	await c.renameat(0, "f.txt", 0, "g.txt");
	await c.unlinkat(0, "g.txt");
	assert.equal(fs.exists("/g.txt"), false);
	assert.equal(await c.write(fid, 3, "def"), 3);
	assert.equal(dec.decode(await c.read(fid, 0, 10)), "abcdef");
	assert.equal((await c.getattr(fid)).size, 6);
	await c.truncate(fid, 2);
	assert.equal(dec.decode(await c.read(fid, 0, 10)), "ab");
	await c.clunk(fid);
});

test("9p: create, mkdir, symlink, readlink, readdir in pieces, unlinkat, rmdir, rename over; without O_EXCL an existing file opens", async () => {
	const { mount } = p9setup();
	const fs = new MemoryFs();
	const { c } = await mount(fs);
	const d = await c.walk(0, []);
	await c.lcreate(d.fid, "new.txt");
	assert.equal(await c.write(d.fid, 0, "hello"), 5, "the fid is now the created file, open");
	assert.equal(fs.readText("/new.txt"), "hello");
	await assert.rejects(c.lcreate((await c.walk(0, [])).fid, "new.txt", O_RDWR | O_EXCL), errno(17));
	await c.mkdir(0, "dir");
	await c.symlink(0, "lnk", "new.txt");
	const l = await c.walk(0, ["lnk"]);
	assert.equal(l.qids[0]!.type, 0x02);
	assert.equal(await c.readlink(l.fid), "new.txt");
	assert.equal((await c.walk(0, ["lnk", "x"])).qids.length, 1, "never walks through a symlink (a partial walk)");
	await assert.rejects(c.walk(l.fid, ["x"]), errno(20));
	for (let i = 0; i < 50; i++) fs.writeFile(`/dir/f${i}`, "");
	const dfid = await c.open("dir");
	const names = await c.readdirAll(dfid, 100);
	assert.equal(names.length, 52);
	assert.deepEqual(names.slice(0, 2), [".", ".."]);
	await assert.rejects(c.unlinkat(0, "dir", 0x200), errno(39));
	await c.unlinkat(0, "lnk");
	fs.writeFile("/other.txt", "other");
	await c.renameat(0, "other.txt", 0, "new.txt");
	assert.equal(fs.readText("/new.txt"), "other");
	const t = await c.open("new.txt", O_WRONLY | O_TRUNC);
	assert.equal(fs.readText("/new.txt"), "");
	await c.clunk(t);
	// Without O_EXCL an existing file is opened; O_TRUNC truncates it.
	fs.writeFile("/racy.txt", "from the host");
	const rc = await c.walk(0, []);
	await c.lcreate(rc.fid, "racy.txt", O_RDWR);
	assert.equal(dec.decode(await c.read(rc.fid, 0, 100)), "from the host");
	await c.clunk(rc.fid);
	const rt = await c.walk(0, []);
	await c.lcreate(rt.fid, "racy.txt", O_RDWR | O_TRUNC);
	assert.equal(await c.write(rt.fid, 0, "guest"), 5);
	assert.equal(fs.readText("/racy.txt"), "guest");
	await assert.rejects(c.lcreate((await c.walk(0, [])).fid, "dir", O_RDWR), errno(21), "a directory is not opened");
});

test("9p: names that are not UTF-8 are refused (EILSEQ), never decoded lossily", async () => {
	const { mount } = p9setup();
	const fs = new MemoryFs({ "�": "the replacement character's own file" });
	const { c } = await mount(fs);
	const bad = Uint8Array.of(0x61, 0xff, 0x62);
	await assert.rejects(c.lcreate((await c.walk(0, [])).fid, bad), errno(84));
	await assert.rejects(c.walk(0, [Uint8Array.of(0xff)]), errno(84), "not aliased to the file named U+FFFD");
	assert.deepEqual(fs.list(), ["�"]);
	assert.equal((await c.walk(0, ["�"])).qids.length, 1);
});

test("9p: errors map errno codes (FsError, Node codes), anything else EIO and logged; readOnly refuses changes with EROFS; Tremove drops the fid", async () => {
	const { mount, logs } = p9setup();
	const fs = filesOnly((p) => {
		if (p === "/acc") throw Object.assign(new Error("denied"), { code: "EACCES" });
		if (p === "/p9") throw new FsError("ENOSPC");
		if (p === "/bug") throw new TypeError("a bug");
		return { read: () => enc.encode("r") };
	});
	const { c, exp } = await mount(fs);
	await assert.rejects(c.open("acc"), errno(13));
	await assert.rejects(c.open("p9"), errno(28));
	await assert.rejects(c.open("bug"), errno(5));
	await assert.rejects(c.lcreate((await c.walk(0, [])).fid, "x"), errno(30));
	await assert.rejects(c.mkdir(0, "m"), errno(30));
	await assert.rejects(c.symlink(0, "s", "t"), errno(95));
	await assert.rejects(c.rpc(T.xattrwalk, new Enc().u32(0).u32(99).str("security.capability")), errno(95));
	await assert.rejects(c.open("ro", O_RDWR), errno(13), "a file without write() is not opened for writing");
	assert.equal(dec.decode(await c.read(await c.open("ro"), 0, 9)), "r");
	assert.equal(logs.length, 1, logs.join("\n"));
	assert.match(logs[0]!, /a bug/);
	assert.equal(exp.stats.errors, 8);

	const mem = new MemoryFs({ "f.txt": "x", d: {} });
	const { c: rc } = await mount(mem, { readOnly: true });
	assert.equal(dec.decode(await rc.read(await rc.open("f.txt"), 0, 9)), "x");
	await assert.rejects(rc.open("f.txt", O_RDWR), errno(30));
	await assert.rejects(rc.open("f.txt", O_RDONLY | O_TRUNC), errno(30));
	await assert.rejects(rc.lcreate((await rc.walk(0, [])).fid, "n"), errno(30));
	await assert.rejects(rc.mkdir(0, "m"), errno(30));
	await assert.rejects(rc.unlinkat(0, "f.txt"), errno(30));
	await assert.rejects(rc.renameat(0, "f.txt", 0, "g"), errno(30));
	const w = await rc.walk(0, ["f.txt"]);
	await assert.rejects(rc.remove(w.fid), errno(30));
	await assert.rejects(rc.getattr(w.fid), errno(9), "the fid is gone after Tremove");
	assert.equal(mem.readText("/f.txt"), "x");
});

test("9p: writes through one fid run in order, even with handlers that finish out of order", async () => {
	const { mount } = p9setup();
	const order: string[] = [];
	const store = new Uint8Array(16);
	const { c } = await mount(filesOnly(() => ({
		read: () => store,
		write: async (off: number, data: Uint8Array) => {
			order.push(dec.decode(data));
			await tick(Math.random() * 5);
			store.set(data, off);
			return data.length;
		},
	})));
	const fid = await c.open("f", O_RDWR);
	await Promise.all(Array.from({ length: 12 }, (_, i) => c.write(fid, 0, String.fromCharCode(97 + i).repeat(4))));
	assert.deepEqual(order, Array.from({ length: 12 }, (_, i) => String.fromCharCode(97 + i).repeat(4)));
	assert.equal(dec.decode(store.subarray(0, 4)), "llll");
});

// ---------------------------------------------------------------------------
// OpfsDisk: extent boundaries, discard, flush and crash, quota failures
// ---------------------------------------------------------------------------

const B = 4096;
const E = OPFS_EXTENT;

/** One file: its bytes now, and what a crash leaves. */
class FakeFile {
	data = new Uint8Array(0);
	durable = new Uint8Array(0);
	open = false;
	flushes = 0;
}

const named = (name: string, msg: string) => Object.assign(new Error(msg), { name });

/** An OpfsDiskDir in memory; writes can fail (a quota on the sum of lengths). */
class FakeDir {
	files = new Map<string, FakeFile>();
	holdOpens = false;
	pending: Array<() => void> = [];
	opens = 0;
	quota = Infinity;
	failFlush = false;

	async list(): Promise<string[]> {
		return [...this.files.keys()];
	}

	open(name: string, create: boolean): Promise<any> {
		const run = (): any => {
			let f = this.files.get(name);
			if (!f) {
				if (!create) throw named("NotFoundError", `${name}: not found`);
				f = new FakeFile();
				this.files.set(name, f);
			}
			if (f.open) throw new DiskInUseError(`${name}: open elsewhere`);
			f.open = true;
			this.opens++;
			return this.#handle(f);
		};
		return new Promise((resolve, reject) => {
			const go = () => {
				try { resolve(run()); } catch (e) { reject(e); }
			};
			if (this.holdOpens) this.pending.push(go);
			else setTimeout(go, 0);
		});
	}

	#handle(f: FakeFile): any {
		let closed = false;
		const live = () => { if (closed) throw named("InvalidStateError", "closed"); };
		const used = () => { let n = 0; for (const x of this.files.values()) n += x.data.length; return n; };
		return {
			read: (buf: Uint8Array, { at }: { at: number }) => {
				live();
				const n = Math.max(0, Math.min(buf.length, f.data.length - at));
				buf.set(f.data.subarray(at, at + n));
				return n;
			},
			write: (buf: Uint8Array, { at }: { at: number }) => {
				live();
				const end = at + buf.length;
				if (end > f.data.length) {
					if (used() + end - f.data.length > this.quota) throw named("QuotaExceededError", "quota");
					const d = new Uint8Array(end);
					d.set(f.data);
					f.data = d;
				}
				f.data.set(buf, at);
				return buf.length;
			},
			getSize: () => { live(); return f.data.length; },
			flush: () => {
				live();
				if (this.failFlush) throw new Error("disk gone");
				f.durable = f.data.slice();
				f.flushes++;
			},
			close: () => { if (!closed) { closed = true; f.open = false; } },
		};
	}

	async remove(name: string): Promise<void> {
		const f = this.files.get(name);
		if (f?.open) throw new DiskInUseError(`${name}: open`);
		this.files.delete(name);
	}

	async size(name: string): Promise<number> {
		const f = this.files.get(name);
		if (!f) throw named("NotFoundError", name);
		return f.data.length;
	}

	release(): void { this.pending.shift()!(); }
	releaseAll(): void { while (this.pending.length) this.release(); }

	crash(): void {
		for (const f of this.files.values()) {
			f.data = f.durable.slice();
			f.open = false;
		}
	}

	extents(): number[] {
		return [...this.files.keys()].filter((n) => /^e\d+$/.test(n)).map((n) => Number(n.slice(1))).sort((a, b) => a - b);
	}
}

const fill = (v: number, n = B) => new Uint8Array(n).fill(v);

async function rd(d: { read(off: number, v: Uint8Array[]): unknown }, off: number, len: number): Promise<Uint8Array> {
	const v = new Uint8Array(len);
	await d.read(off, [v]);
	return v;
}

/** A formatted disk of `size` bytes in a fresh directory. */
async function fresh(size = 64 * 1048576, opts: { maxOpen?: number; onError?: (e: unknown) => void } = {}) {
	const dir = new FakeDir();
	const d = await OpfsDisk.open(dir, { name: "kwdisk:test", ...quiet, ...opts });
	await d.format({ identity: `test size=${size}`, size });
	return { dir, d };
}

test("opfs: reads and writes across an extent boundary and over several views; 512-byte writes need no read-modify-write", async () => {
	const { dir, d } = await fresh();
	const a = fill(1, 3 * B), b = fill(2, 2 * B);
	await d.write(E - 2 * B, [a, b]); // 5 blocks from 2 before the boundary
	assert.equal(d.stats.fileWrites, 2, "one write for each contiguous span on disk");
	assert.deepEqual(dir.extents(), [0, 1]);
	assert.equal(dir.files.get("e0")!.data.length, E);
	assert.equal(dir.files.get("e1")!.data.length, 3 * B);
	const x = new Uint8Array(B), y = new Uint8Array(4 * B);
	await d.read(E - 2 * B, [x, y]);
	assert.equal(d.stats.fileReads, 2, "one read for each contiguous span on disk");
	assert.deepEqual(x, fill(1));
	assert.deepEqual(y, Uint8Array.from([...fill(1, 2 * B), ...fill(2, 2 * B)]));
	await d.write(E + 512, [fill(9, 512)]);
	assert.deepEqual((await rd(d, E, B)).subarray(0, 1536), Uint8Array.from([...fill(1, 512), ...fill(9, 512), ...fill(1, 512)]));
});

test("opfs: discard deletes a wholly covered extent, zeroes a partial one, and never extends a file with zeros", async () => {
	const { dir, d } = await fresh(32 * 1048576);
	await d.write(0, [fill(1, 4 * B)]);
	await d.write(E, [fill(2, 4 * B)]);
	await d.write(3 * E, [fill(3, B)]); // the last extent
	await d.discard(E, E); // all of extent 1
	assert.deepEqual(dir.extents(), [0, 3]);
	assert.equal(d.stats.deletes, 1);
	assert.deepEqual(await rd(d, E, B), fill(0));
	await d.writeZeroes(B, 8 * B); // blocks 1..8 of extent 0, a file 4 blocks long
	assert.equal(dir.files.get("e0")!.data.length, 4 * B, "zeros past the end are not written");
	assert.deepEqual(await rd(d, 0, 2 * B), Uint8Array.from([...fill(1), ...fill(0)]));
	await d.discard(2 * E, 2 * E); // extent 2 (missing) and 3 (the last)
	assert.deepEqual(dir.extents(), [0]);
	await d.write(E + B, [fill(4)]); // a deleted extent comes back on a write
	assert.deepEqual(await rd(d, E, 2 * B), Uint8Array.from([...fill(0), ...fill(4)]));
});

test("opfs: flush touches only the extents written since the last flush; a crash keeps exactly what was flushed", async () => {
	const { dir, d } = await fresh();
	await d.write(0, [fill(1)]);
	await d.write(2 * E, [fill(2)]);
	await d.flush();
	assert.equal(dir.files.get("e0")!.flushes, 1);
	assert.equal(dir.files.get("e2")!.flushes, 1);
	await d.write(B, [fill(3)]);
	await d.flush();
	assert.equal(dir.files.get("e0")!.flushes, 2);
	assert.equal(dir.files.get("e2")!.flushes, 1, "an extent not written since is not flushed");
	await d.write(2 * E, [fill(9)]); // not flushed
	dir.crash();
	const again = await OpfsDisk.open(dir, { name: "kwdisk:test", ...quiet });
	assert.deepEqual(await rd(again, 0, 2 * B), Uint8Array.from([...fill(1), ...fill(3)]));
	assert.deepEqual(await rd(again, 2 * E, B), fill(2), "the write after the last flush is gone");
});

test("opfs: a failed write throws (quota) and reports to onError; a failed flush stays dirty and retries", async () => {
	const errors: unknown[] = [];
	const { dir, d } = await fresh(64 * 1048576, { onError: (e) => errors.push(e) });
	await d.write(0, [fill(1)]);
	dir.quota = dir.files.get("meta")!.data.length + B + 512;
	await assert.rejects(Promise.resolve().then(() => d.write(E, [fill(2)])), { name: "QuotaExceededError" });
	assert.equal(errors.length, 1);
	assert.equal((errors[0] as Error).name, "QuotaExceededError");
	assert.throws(() => d.write(B, [fill(2)]), { name: "QuotaExceededError" }, "the open extent fails synchronously");
	assert.equal(errors.length, 2);
	assert.equal(d.stats.errors, 2);
	dir.quota = Infinity;
	await d.write(B, [fill(2)]);
	dir.failFlush = true;
	assert.throws(() => d.flush(), /disk gone/);
	assert.equal(errors.length, 3);
	dir.failFlush = false;
	await d.flush();
	assert.equal(dir.files.get("e0")!.durable.length, 2 * B);
});

test("opfs: handles open lazily and requests on one extent keep their order; the guest's page may change after submission", async () => {
	const { dir, d } = await fresh(64 * 1048576, { maxOpen: 2 });
	await d.write(0, [fill(1)]);
	await d.write(E, [fill(2)]);
	await d.write(2 * E, [fill(3)]); // a third handle: the first one is closed
	assert.equal(d.stats.evictions, 1);
	dir.holdOpens = true;
	const data = fill(7);
	const w = d.write(0, [data]);
	assert.ok(w instanceof Promise, "extent 0's handle must be opened again");
	data.fill(8); // the guest's page changes after the submission: the write took a copy
	const w2 = d.write(B / 2, [fill(5, 512)]);
	const r = d.read(0, [new Uint8Array(B)]);
	assert.ok(w2 instanceof Promise && r instanceof Promise, "later requests on the extent wait for the first");
	const out = new Uint8Array(B);
	const r2 = d.read(0, [out]);
	assert.equal(dir.pending.length, 1, "one open for all of them");
	dir.releaseAll();
	await Promise.all([w, w2, r, r2]);
	const want = fill(7);
	want.fill(5, 2048, 2560);
	assert.deepEqual(out, want);
	dir.holdOpens = false;
});

