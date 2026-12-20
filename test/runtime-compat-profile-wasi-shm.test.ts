import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createKernelOn } from "../src/core/kernel.ts";
import {
	CMD_SHM_READ,
	CMD_SHM_STAT,
	CMD_SHM_UNLINK,
	CMD_SHM_WRITE,
	ShmProtoUnsupportedError,
	errnoToShmError,
	shmProtoRead,
	shmProtoStat,
	shmProtoUnlink,
	shmProtoWrite,
} from "../src/core/shm-proto.ts";
import { TTY_PORT, type Vsock, type VsockConnection } from "../src/core/vsock.ts";

function makeMockVsock(handler: (sent: Uint8Array[], emit: (b: Uint8Array) => void, close: () => void) => void): Vsock {
	return {
		async connect(port: number): Promise<VsockConnection> {
			assert.equal(port, TTY_PORT);
			const dataListeners = new Set<(b: Uint8Array) => void>();
			const closeListeners = new Set<() => void>();
			const sent: Uint8Array[] = [];
			let isClosed = false;
			let resolveClosed!: (r: "closed" | "reset") => void;
			const closed = new Promise<"closed" | "reset">((res) => {
				resolveClosed = res;
			});
			const emit = (b: Uint8Array) => {
				for (const cb of dataListeners) cb(b);
			};
			const doClose = () => {
				if (isClosed) return;
				isClosed = true;
				resolveClosed("closed");
				for (const cb of closeListeners) cb();
			};
			return {
				peerCid: 3,
				port,
				localPort: 50000,
				remotePort: port,
				readable: new ReadableStream(),
				writable: new WritableStream(),
				closed,
				write(chunk: Uint8Array) {
					sent.push(chunk.slice());
					handler(sent, emit, doClose);
				},
				close: doClose,
				reset: doClose,
				onData(cb) {
					dataListeners.add(cb);
					return () => dataListeners.delete(cb);
				},
				onClose(cb) {
					closeListeners.add(cb);
					return () => closeListeners.delete(cb);
				},
			};
		},
		listen() {
			return {
				port: 0,
				accept: async () => null,
				close() {},
				async *[Symbol.asyncIterator]() {},
			};
		},
	};
}

function i32le(v: number): Uint8Array {
	const out = new Uint8Array(4);
	new DataView(out.buffer).setInt32(0, v, true);
	return out;
}

function u64le(v: bigint): Uint8Array {
	const out = new Uint8Array(8);
	new DataView(out.buffer).setBigUint64(0, v, true);
	return out;
}

describe("shm-proto binary CMD_SHM_* client", () => {
	it("maps Linux negative errnos to ShmError codes", () => {
		assert.equal(errnoToShmError(-2, "read", "x").code, "ENOENT");
		assert.equal(errnoToShmError(-17, "write", "x").code, "EEXIST");
		assert.equal(errnoToShmError(-21, "read", "x").code, "EISDIR");
		assert.equal(errnoToShmError(-22, "stat", "x").code, "EINVAL");
		assert.equal(errnoToShmError(-12, "read", "x").code, "ENOMEM");
		assert.equal(errnoToShmError(-5, "read", "x").code, "EIO");
	});

	it("encodes CMD_SHM_READ and streams back raw bytes", async () => {
		const payload = new TextEncoder().encode("hello-shm-binary");
		const vsock = makeMockVsock((sent, emit, close) => {
			if (sent.length !== 1) return;
			const req = sent[0]!;
			assert.equal(req[0], CMD_SHM_READ);
			const len = req[2]! | (req[3]! << 8);
			assert.equal(new TextDecoder().decode(req.subarray(4, 4 + len)), "buf1");
			emit(i32le(0));
			emit(u64le(BigInt(payload.byteLength)));
			emit(payload.subarray(0, 5));
			emit(payload.subarray(5));
			close();
		});
		const out = await shmProtoRead(vsock, "buf1");
		assert.deepEqual(out, payload);
	});

	it("encodes CMD_SHM_WRITE with mode, O_EXCL flag, and trailing raw bytes", async () => {
		const body = new Uint8Array([1, 2, 3, 4, 5]);
		let sawHeader = false;
		let sawBody = false;
		const vsock = makeMockVsock((sent, emit, close) => {
			if (sent.length === 1) {
				const hdr = sent[0]!;
				assert.equal(hdr[0], CMD_SHM_WRITE);
				const dv = new DataView(hdr.buffer, hdr.byteOffset + 4);
				assert.equal(dv.getUint16(0, true), 0o640);
				assert.equal(dv.getUint16(2, true), 1);
				assert.equal(dv.getUint32(4, true), body.byteLength);
				assert.equal(new TextDecoder().decode(hdr.subarray(12)), "out1");
				sawHeader = true;
			} else if (sent.length === 2) {
				assert.deepEqual(sent[1], body);
				sawBody = true;
				emit(i32le(0));
				close();
			}
		});
		await shmProtoWrite(vsock, "out1", body, 0o640, true);
		assert.equal(sawHeader, true);
		assert.equal(sawBody, true);
	});

	it("handles CMD_SHM_STAT (file, ENOENT->null) and CMD_SHM_UNLINK", async () => {
		const vsockStat = makeMockVsock((sent, emit, close) => {
			assert.equal(sent[0]![0], CMD_SHM_STAT);
			const resp = new Uint8Array(13);
			resp.set(i32le(0), 0);
			resp.set(u64le(4096n), 4);
			resp[12] = 0;
			emit(resp);
			close();
		});
		assert.deepEqual(await shmProtoStat(vsockStat, "f"), { size: 4096, isDir: false });

		const vsockMiss = makeMockVsock((_sent, emit, close) => {
			emit(i32le(-2));
			close();
		});
		assert.equal(await shmProtoStat(vsockMiss, "missing"), null);

		const vsockUnlink = makeMockVsock((sent, emit, close) => {
			assert.equal(sent[0]![0], CMD_SHM_UNLINK);
			emit(i32le(0));
			close();
		});
		await shmProtoUnlink(vsockUnlink, "f");
	});

	it("throws ShmProtoUnsupportedError on legacy TTY_ERROR frame", async () => {
		const msg = new TextEncoder().encode("expected OPEN frame");
		const vsock = makeMockVsock((_sent, emit, close) => {
			const frame = new Uint8Array(4 + msg.byteLength);
			frame[0] = 5;
			frame[1] = 0;
			frame[2] = msg.byteLength & 0xff;
			frame[3] = (msg.byteLength >>> 8) & 0xff;
			frame.set(msg, 4);
			emit(frame);
			close();
		});
		await assert.rejects(() => shmProtoRead(vsock, "buf1"), ShmProtoUnsupportedError);
	});

	it("rejects invalid shm names before connecting", async () => {
		const vsock = makeMockVsock(() => {
			assert.fail("should not connect for invalid name");
		});
		await assert.rejects(() => shmProtoRead(vsock, "../escape"), { code: "EINVAL" });
		await assert.rejects(() => shmProtoRead(vsock, ""), { code: "EINVAL" });
	});
});

describe("kernel profile() and wasi wiring", () => {
	it("returns a v2 ProfileReport when kw_prof is exported and undefined otherwise", async () => {
		const logs: string[] = [];
		const vmNoProf = await createKernelOn(
			{ name: "node" },
			{ profile: true, log: (m) => logs.push(m) },
		);
		const memNoProf = new WebAssembly.Memory({ initial: 1 });
		vmNoProf.attachRuntime({
			machine: {
				memory: memNoProf,
				bootConsole: new ReadableStream(),
				closed: Promise.resolve(),
				exports: {},
				close() {
					vmNoProf.finishWithExit({ kind: "stopped", code: 0 });
				},
			},
			write() {},
			resize() {},
			close() {
				vmNoProf.finishWithExit({ kind: "stopped", code: 0 });
			},
		});
		assert.equal(await vmNoProf.profile(), undefined);
		assert.ok(logs.some((l) => l.includes("kw_prof")));
		await vmNoProf.stop();

		// Minimal kw_prof v2 layout (header at offset 64, 1 ring of 4 records of 64 B at offset 256).
		const mem = new WebAssembly.Memory({ initial: 1 });
		const dv = new DataView(mem.buffer);
		const base = 64;
		dv.setUint32(base + 0, 2, true); // version = 2
		dv.setUint32(base + 16, 1, true); // nr_cpus = 1
		dv.setUint32(base + 20, 4, true); // ring entries
		dv.setUint32(base + 24, 64, true); // record size
		dv.setUint32(base + 28, 320, true); // ring stride
		dv.setUint32(base + 32, 192, true); // rings offset from kw_prof (64 + 192 = 256)
		dv.setUint32(base + 44, 16, true); // maxFiles
		dv.setUint32(base + 48, 64, true); // pathSize
		const kwProfGlobal = new WebAssembly.Global({ value: "i32", mutable: false }, base);

		const vm = await createKernelOn({ name: "node" }, { profile: { insns: 1000 } });
		vm.attachRuntime({
			machine: {
				memory: mem,
				bootConsole: new ReadableStream(),
				closed: Promise.resolve(),
				exports: { kw_prof: kwProfGlobal },
				close() {
					vm.finishWithExit({ kind: "stopped", code: 0 });
				},
			},
			write() {},
			resize() {},
			close() {
				vm.finishWithExit({ kind: "stopped", code: 0 });
			},
		});
		const report = await vm.profile();
		assert.ok(report);
		assert.equal(report.version, 2);
		assert.equal(report.cpus, 1);
		assert.equal(report.insnPeriod, 1000);
		await vm.stop();

		// Fallback 1: exports.kw_prof_data WebAssembly.Global
		const vmData = await createKernelOn({ name: "node" }, { profile: { insns: 2000 } });
		vmData.attachRuntime({
			machine: {
				memory: mem,
				bootConsole: new ReadableStream(),
				closed: Promise.resolve(),
				exports: { kw_prof_data: kwProfGlobal },
				close() {
					vmData.finishWithExit({ kind: "stopped", code: 0 });
				},
			},
			write() {},
			resize() {},
			close() {
				vmData.finishWithExit({ kind: "stopped", code: 0 });
			},
		});
		const reportData = await vmData.profile();
		assert.ok(reportData);
		assert.equal(reportData.version, 2);
		assert.equal(reportData.insnPeriod, 2000);
		await vmData.stop();

		// Fallback 2: exports.kw_prof_addr() returning number
		const vmAddrNum = await createKernelOn({ name: "node" }, { profile: { insns: 3000 } });
		vmAddrNum.attachRuntime({
			machine: {
				memory: mem,
				bootConsole: new ReadableStream(),
				closed: Promise.resolve(),
				exports: { kw_prof_addr: () => base },
				close() {
					vmAddrNum.finishWithExit({ kind: "stopped", code: 0 });
				},
			},
			write() {},
			resize() {},
			close() {
				vmAddrNum.finishWithExit({ kind: "stopped", code: 0 });
			},
		});
		const reportAddrNum = await vmAddrNum.profile();
		assert.ok(reportAddrNum);
		assert.equal(reportAddrNum.version, 2);
		assert.equal(reportAddrNum.insnPeriod, 3000);
		await vmAddrNum.stop();

		// Fallback 3: exports.kw_prof_addr() returning bigint (wasm64 pointer)
		const vmAddrBig = await createKernelOn({ name: "node" }, { profile: { insns: 4000 } });
		vmAddrBig.attachRuntime({
			machine: {
				memory: mem,
				bootConsole: new ReadableStream(),
				closed: Promise.resolve(),
				exports: { kw_prof_addr: () => BigInt(base) },
				close() {
					vmAddrBig.finishWithExit({ kind: "stopped", code: 0 });
				},
			},
			write() {},
			resize() {},
			close() {
				vmAddrBig.finishWithExit({ kind: "stopped", code: 0 });
			},
		});
		const reportAddrBig = await vmAddrBig.profile();
		assert.ok(reportAddrBig);
		assert.equal(reportAddrBig.version, 2);
		assert.equal(reportAddrBig.insnPeriod, 4000);
		await vmAddrBig.stop();
	});

	it("starts and closes platform.serveWasi when opts.wasi is enabled", async () => {
		let started = 0;
		let closed = 0;
		const vm = await createKernelOn(
			{
				name: "node",
				serveWasi: (vsock) => {
					assert.ok(vsock);
					started++;
					return {
						close() {
							closed++;
						},
					};
				},
			},
			{ wasi: true },
		);
		vm.attachRuntime({
			machine: {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream(),
				closed: Promise.resolve(),
				close() {
					vm.finishWithExit({ kind: "stopped", code: 0 });
				},
			},
			write() {},
			resize() {},
			close() {
				vm.finishWithExit({ kind: "stopped", code: 0 });
			},
		});
		assert.equal(started, 1);
		assert.equal(closed, 0);
		await vm.stop();
		assert.equal(closed, 1);
	});
});
