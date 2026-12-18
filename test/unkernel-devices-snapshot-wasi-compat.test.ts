import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	DEVICE_SPEC_VERSION,
	EXIT_PANIC,
	STACK_DROPPED,
	WASI_ERRNO,
	WasiHost,
	buildDisks,
	closeDisk,
	coreDevices,
	decodeKernelSnapshot,
	encodeKernelSnapshot,
	extendDevices,
	isDiskSpec,
	isNetSpec,
	nowNs,
	type KernelSnapshot,
	type WasiKernelTarget,
} from "../src/core/index.ts";
import { nodeDevices } from "../src/node.ts";
import { webDevices } from "../src/web.ts";

test("Unkernel MIT coreDevices, nodeDevices, webDevices, and spec predicates", async () => {
	assert.equal(DEVICE_SPEC_VERSION, 1);
	assert.equal(typeof coreDevices.disks.http, "function");
	assert.equal(typeof coreDevices.backends.wisp, "function");
	assert.equal(typeof nodeDevices.disks.file, "function");
	assert.equal(typeof nodeDevices.backends.direct, "function");
	assert.equal(typeof webDevices.disks.data, "function");

	const custom = extendDevices(coreDevices, { backends: {} });
	assert.equal(typeof custom.disks.http, "function");

	assert.equal(isDiskSpec({ kind: "file", path: "/tmp/a.img" }), true);
	assert.equal(isDiskSpec({ read: () => new Uint8Array(0) }), false);
	assert.equal(isNetSpec({ kind: "net", backend: { kind: "wisp", servers: "wss://example.com" } }), true);

	const tmpFile = path.join(os.tmpdir(), `wasys-dev-test-${process.pid}.img`);
	fs.writeFileSync(tmpFile, new Uint8Array(4096));
	try {
		const built = await buildDisks([{ kind: "file", path: tmpFile, readOnly: true }], nodeDevices, {
			module: {} as WebAssembly.Module,
			log: () => {},
			onDiskError: () => {},
		});
		assert.equal(built.disks.length, 1);
		assert.equal(built.skipped.length, 0);
		await closeDisk(built.disks[0]!);
	} finally {
		fs.rmSync(tmpFile, { force: true });
	}
});

test("Unkernel MIT KernelSnapshot encodeKernelSnapshot / decodeKernelSnapshot round-trip", () => {
	const memory = new Uint8Array(65536 * 2);
	memory[0] = 0x41;
	memory[65536 + 123] = 0x7f;

	const snap: KernelSnapshot = {
		version: 1,
		fingerprint: "test-fp-1",
		cpus: 2,
		memory64: true,
		memory,
		freeBytes: 4096,
		monotonicMs: 42.5,
		consoleSize: (24 << 16) | 80,
		input: new Uint8Array([1, 2, 3]),
		disks: [{ name: "wda", identity: "zero", gen: 1, stamp: "s" }],
		devices: { network: { mac: [2, 0, 0, 0, 0, 1] } },
	};

	const encoded = encodeKernelSnapshot(snap);
	const decoded = decodeKernelSnapshot(encoded);
	assert.equal(decoded.version, 1);
	assert.equal(decoded.fingerprint, "test-fp-1");
	assert.equal(decoded.cpus, 2);
	assert.equal(decoded.memory64, true);
	assert.equal(decoded.memory[0], 0x41);
	assert.equal(decoded.memory[65536 + 123], 0x7f);
	assert.deepEqual(decoded.input, new Uint8Array([1, 2, 3]));
	assert.deepEqual(decoded.disks, snap.disks);
	assert.deepEqual(decoded.devices.network?.mac, [2, 0, 0, 0, 0, 1]);
});

test("Unkernel MIT WasiHost WASI preview1 imports", () => {
	assert.equal(EXIT_PANIC, 253);
	assert.equal(typeof STACK_DROPPED, "symbol");
	assert.equal(typeof nowNs(), "bigint");

	const mem = new WebAssembly.Memory({ initial: 1 });
	const outChunks: Uint8Array[] = [];
	const target: WasiKernelTarget = {
		memory: mem,
		input: [],
		inputOffset: 0,
		result: null,
		idleWake: null,
		poller: null,
		stats: { idles: 0, yields: 0 },
		log: () => {},
		exit: () => {},
		consoleWrite: (u8, ptr, len) => {
			outChunks.push(u8.slice(ptr, ptr + len));
		},
		watchIrqWord: () => {},
	};
	const host = new WasiHost(target, { args: ["vmlinux", "console=ttyS0"] });
	const imps = host.imports() as Record<string, (...a: never[]) => number>;

	const dv = new DataView(mem.buffer);
	const u8 = new Uint8Array(mem.buffer);
	assert.equal(imps.args_sizes_get!(0 as never, 4 as never), WASI_ERRNO.SUCCESS);
	assert.equal(dv.getUint32(0, true), 2);
	assert.equal(imps.clock_time_get!(0 as never, 0n as never, 16 as never), WASI_ERRNO.SUCCESS);
	assert.equal(dv.getBigUint64(16, true) > 0n, true);
	assert.equal(imps.random_get!(32 as never, 16 as never), WASI_ERRNO.SUCCESS);

	const msg = new TextEncoder().encode("hi");
	u8.set(msg, 64);
	dv.setUint32(80, 64, true);
	dv.setUint32(84, msg.length, true);
	assert.equal(imps.fd_write!(1 as never, 80 as never, 1 as never, 88 as never), WASI_ERRNO.SUCCESS);
	assert.equal(dv.getUint32(88, true), 2);
	assert.equal(new TextDecoder().decode(outChunks[0]!), "hi");
});
