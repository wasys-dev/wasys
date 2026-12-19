import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";

import { MemFs } from "../src/core/fs.ts";
import { MountManager } from "../src/core/fs.ts";
import { normalizeDistroArch } from "../src/core/binary.ts";
import { adaptDiskToBlockDeviceStorage, adaptFsToKernelFS, adaptHostFsToVirtioFS, bootWithRuntime, type KernelRuntimeModule } from "../src/core/runtime-adapter.ts";
import { fetchDistro, createCodeArenaBridge, createKernel, decodeKernelSnapshot, encodeKernelSnapshot, NetStack, parseImageReference } from "../src/node.ts";
import { WorkerKernel, createInProcessWorkerTransport } from "../src/core/worker-kernel.ts";
import { fetchDistroFrom } from "../src/node/distro-fetch.ts";
import { CLI_HELP, buildKernelOptionsFromCli, parseCliArgs } from "../src/cli.ts";

test("normalizeDistroArch defaults to x86_64 and maps aliases", () => {
	assert.equal(normalizeDistroArch(), "x86_64");
	assert.equal(normalizeDistroArch("amd64"), "x86_64");
	assert.equal(normalizeDistroArch("aarch64"), "arm64");
	assert.equal(normalizeDistroArch("arm64"), "arm64");
	assert.equal(normalizeDistroArch("rv64"), "riscv64");
	assert.equal(normalizeDistroArch("i686"), "x86_32");
});

test("adaptDiskToBlockDeviceStorage adapts wasys BlockDevice and unkernel Disk with stats", async () => {
	const raw = new Uint8Array(4096);
	raw.set([1, 2, 3, 4], 512);
	let reads = 0;
	let writes = 0;
	const wasysDisk = {
		sectorSize: 512,
		sizeBytes: 4096,
		async read(offset: number, length: number) {
			return raw.subarray(offset, offset + length);
		},
		async write(offset: number, data: Uint8Array) {
			raw.set(data, offset);
		},
	};
	const adaptedWasys = adaptDiskToBlockDeviceStorage(wasysDisk, (d) => {
		reads += d.reads ?? 0;
		writes += d.writes ?? 0;
	});
	assert.equal(adaptedWasys.capacity, 4096);
	const out = new Uint8Array(4);
	assert.equal(await adaptedWasys.read(512, out), 4);
	assert.deepEqual([...out], [1, 2, 3, 4]);
	assert.equal(await adaptedWasys.write!(1024, new Uint8Array([9, 8])), 2);
	assert.equal(raw[1024], 9);
	assert.equal(reads, 1);
	assert.equal(writes, 1);

	const unkernelBacking = new Uint8Array(4096);
	unkernelBacking.set([7, 6, 5, 4], 0);
	const unkernelDisk = {
		capacity: 4096,
		read(_offset: number, bufs: Uint8Array[]) {
			bufs[0]!.set(unkernelBacking.subarray(0, bufs[0]!.byteLength));
		},
		write(offset: number, bufs: Uint8Array[]) {
			unkernelBacking.set(bufs[0]!, offset);
		},
	};
	const adaptedUnkernel = adaptDiskToBlockDeviceStorage(unkernelDisk);
	assert.equal(adaptedUnkernel.capacity, 4096);
	const out2 = new Uint8Array(4);
	assert.equal(await adaptedUnkernel.read(0, out2), 4);
	assert.deepEqual([...out2], [7, 6, 5, 4]);
	assert.equal(await adaptedUnkernel.write!(16, new Uint8Array([42])), 1);
	assert.equal(unkernelBacking[16], 42);
});

test("adaptFsToKernelFS provides POSIX errno, fsync, and statfs", async () => {
	const mem = new MemFs();
	const rw = adaptFsToKernelFS(mem, false);
	assert.equal(typeof rw.fsync, "function");
	assert.equal(typeof rw.statfs, "function");
	const st = await rw.statfs!();
	assert.equal(st.bsize, 4096);
	await assert.rejects(() => rw.getattr("/missing"), (err: { errno?: number }) => err.errno === 2);

	const ro = adaptFsToKernelFS(mem, true);
	assert.equal(ro.mkdir, undefined);
	assert.equal(ro.write, undefined);
	assert.equal(ro.create, undefined);

	const noMkdirFs = { ...mem, mkdir: undefined } as unknown as MemFs;
	const rwNoMkdir = adaptFsToKernelFS(noMkdirFs, false);
	await assert.rejects(() => rwNoMkdir.mkdir!("/", "x"), (err: { code?: string; errno?: number }) => err.code === "EROFS" && err.errno === 30);
});

test("adaptHostFsToVirtioFS returns WeakMap-compatible interned object nodes and FSError instances", async () => {
	class MockFSError extends Error {
		readonly errno: number;
		constructor(code: string, message = code) {
			super(message);
			this.errno = code === "ENOENT" ? 2 : 5;
		}
	}
	const mem = new MemFs({ "/a.txt": new TextEncoder().encode("hi") });
	const vfs = adaptHostFsToVirtioFS(mem, false, MockFSError);
	assert.equal(typeof vfs.root, "object");
	const wm = new WeakMap<object, number>();
	wm.set(vfs.root, 1);
	const n1 = await vfs.lookup(vfs.root, "a.txt");
	const n2 = await vfs.lookup(vfs.root, "a.txt");
	assert.ok(n1 && n1 === n2, "lookup should preserve object identity for st_ino stability");
	wm.set(n1, 2);
	assert.equal(wm.get(n2!), 2);
	await assert.rejects(() => vfs.getattr({ path: "/missing" }), (err: unknown) => err instanceof MockFSError && err.errno === 2);

	// Full CRUD lifecycle on interned object nodes
	const dirNode = await vfs.mkdir!(vfs.root, "sub");
	assert.equal(dirNode.path, "/sub");
	const created = await vfs.create!(dirNode, "note.txt");
	assert.equal(created.node.path, "/sub/note.txt");
	const payload = new TextEncoder().encode("virtio-fs-ok");
	assert.equal(await vfs.write!(created.node, created.handle, 0n, payload), payload.byteLength);
	const readBack = await vfs.read!(created.node, created.handle, 0n, payload.byteLength);
	assert.equal(new TextDecoder().decode(readBack), "virtio-fs-ok");
	await vfs.flush!();
	await vfs.fsync!();
	const statfs = await vfs.statfs!();
	assert.equal(statfs.blockSize, 4096);
	const entries = await vfs.readdir!(dirNode);
	assert.equal(entries.length, 1);
	assert.equal(entries[0]!.name, "note.txt");
	await vfs.rename!(dirNode, "note.txt", dirNode, "renamed.txt");
	assert.ok(await vfs.lookup(dirNode, "renamed.txt"));
	await vfs.unlink!(dirNode, "renamed.txt");
	assert.equal(await vfs.lookup(dirNode, "renamed.txt"), undefined);
});

test("bootWithRuntime bridges opts.net frames via ethernetNetwork().addPort", async () => {
	const receivedByGuest: Uint8Array[] = [];
	const receivedByHost: Uint8Array[] = [];
	let portClosed = false;
	let netClosed = false;
	let guestRx: ((frame: Uint8Array) => void | PromiseLike<void>) | undefined;

	const runtime: KernelRuntimeModule = {
		ethernetNetwork() {
			return {
				addPort(receive) {
					guestRx = receive;
					return {
						async send(frame) {
							receivedByGuest.push(frame);
						},
						close() {
							portClosed = true;
						},
					};
				},
				close() {
					netClosed = true;
				},
			};
		},
		ethernetDevice(network) {
			return { kind: "eth", network };
		},
		async bootMachine() {
			let resolveClosed!: () => void;
			const closed = new Promise<void>((r) => {
				resolveClosed = r;
			});
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream({ start(c) { c.close(); } }),
				closed,
				close() {
					resolveClosed();
				},
			};
		},
	};

	let onFrameCb: ((frame: Uint8Array) => void) | undefined;
	const handle = await bootWithRuntime(
		runtime,
		{
			net: {
				onFrame(cb: (frame: Uint8Array) => void) {
					onFrameCb = cb;
				},
				sendFrame(frame: Uint8Array) {
					receivedByHost.push(frame);
				},
			} as unknown as NonNullable<Parameters<typeof bootWithRuntime>[1]["net"]>,
		},
		new MountManager(),
		createCodeArenaBridge(),
		() => {},
		() => {},
	);

	onFrameCb?.(new Uint8Array([0xaa, 0xbb]));
	await guestRx?.(new Uint8Array([0xcc, 0xdd]));
	assert.deepEqual([...receivedByGuest[0]!], [0xaa, 0xbb]);
	assert.deepEqual([...receivedByHost[0]!], [0xcc, 0xdd]);
	handle.close();
	assert.equal(portClosed, true);
	assert.equal(netClosed, true);
});

test("fetchDistroFrom defaults to x86_64 and selects arm64 when requested", async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wasys-distro-arch-"));
	const originalFetch = globalThis.fetch;
	try {
		const pkgRoot = path.join(tmpDir, "pkg");
		const cacheDir = path.join(tmpDir, "cache");
		await fs.mkdir(pkgRoot, { recursive: true });
		await fs.writeFile(path.join(pkgRoot, "package.json"), JSON.stringify({ version: "0.1.0" }));

		const x64Bytes = new Uint8Array([1, 2, 3, 4]);
		const arm64Bytes = new Uint8Array([5, 6, 7, 8, 9]);
		const x64Sha = createHash("sha256").update(x64Bytes).digest("hex");
		const arm64Sha = createHash("sha256").update(arm64Bytes).digest("hex");
		const indexJson = {
			abi: 1,
			base: null,
			distros: [
				{ name: "alpine", arch: "x86_64", file: "alpine-x86_64.erofs", size: x64Bytes.byteLength, sha256: x64Sha, image: "alpine:latest" },
				{ name: "alpine", arch: "arm64", file: "alpine-arm64.erofs", size: arm64Bytes.byteLength, sha256: arm64Sha, image: "alpine:latest" },
			],
		};
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/distros.json")) return new Response(JSON.stringify(indexJson), { status: 200 });
			if (url.endsWith("/alpine-x86_64.erofs")) return new Response(x64Bytes, { status: 200 });
			if (url.endsWith("/alpine-arm64.erofs")) return new Response(arm64Bytes, { status: 200 });
			return new Response("not found", { status: 404 });
		}) as typeof fetch;

		const defaultPath = await fetchDistroFrom(pkgRoot, "alpine", {
			cacheDir,
			releaseUrl: "https://example.test/releases/v1",
			local: false,
		});
		assert.equal(path.basename(defaultPath), "alpine-x86_64.erofs");

		const arm64Path = await fetchDistroFrom(pkgRoot, "alpine", {
			arch: "aarch64",
			cacheDir,
			releaseUrl: "https://example.test/releases/v1",
			local: false,
		});
		assert.equal(path.basename(arm64Path), "alpine-arm64.erofs");

		const viaFetchDistro = await fetchDistro("alpine", {
			arch: "arm64",
			cacheDir,
			releaseUrl: "https://example.test/releases/v1",
			local: false,
		});
		assert.equal(viaFetchDistro.arch, "arm64");
		assert.equal(path.basename(viaFetchDistro.path), "alpine-arm64.erofs");
	} finally {
		globalThis.fetch = originalFetch;
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test("CLI --oci defaults to x86_64 and supports explicit arm64/aarch64", () => {
	assert.match(CLI_HELP, /--oci <image>/);
	const defaultCli = parseCliArgs(["--oci", "alpine:latest"]);
	const defaultKernelOpts = buildKernelOptionsFromCli(defaultCli);
	assert.deepEqual(defaultKernelOpts.oci, { reference: "alpine:latest", arch: "x86_64" });

	const armCli = parseCliArgs(["--oci", "ubuntu:24.04", "--arch", "aarch64"]);
	const armKernelOpts = buildKernelOptionsFromCli(armCli);
	assert.deepEqual(armKernelOpts.oci, { reference: "ubuntu:24.04", arch: "arm64" });
});

test("bootWithRuntime wires NetStack via attach() and answers guest ARP over ethernetNetwork", async () => {
	const toGuestFrames: Uint8Array[] = [];
	let guestRx: ((frame: Uint8Array) => void | PromiseLike<void>) | undefined;
	const runtime: KernelRuntimeModule = {
		ethernetNetwork() {
			return {
				addPort(receive) {
					guestRx = receive;
					return {
						async send(frame) {
							toGuestFrames.push(new Uint8Array(frame));
						},
						close() {},
					};
				},
				close() {},
			};
		},
		ethernetDevice(network) {
			return { kind: "eth", network };
		},
		async bootMachine() {
			let resolveClosed!: () => void;
			const closed = new Promise<void>((r) => {
				resolveClosed = r;
			});
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream({ start(c) { c.close(); } }),
				closed,
				close() {
					resolveClosed();
				},
			};
		},
	};
	const stack = new NetStack({ backend: {} as never });
	const handle = await bootWithRuntime(
		runtime,
		{ net: stack as unknown as NonNullable<Parameters<typeof bootWithRuntime>[1]["net"]> },
		new MountManager(),
		createCodeArenaBridge(),
		() => {},
		() => {},
	);
	// Build an ARP Who-Has 10.0.2.2 (gateway) request from 10.0.2.15
	const arp = new Uint8Array(42);
	arp.fill(0xff, 0, 6);
	arp.set([0x52, 0x54, 0x00, 0x12, 0x34, 0x56], 6);
	arp.set([0x08, 0x06, 0x00, 0x01, 0x08, 0x00, 0x06, 0x04, 0x00, 0x01], 12);
	arp.set([0x52, 0x54, 0x00, 0x12, 0x34, 0x56, 10, 0, 2, 15], 22);
	arp.set([0, 0, 0, 0, 0, 0, 10, 0, 2, 2], 32);
	await guestRx?.(arp);
	assert.equal(toGuestFrames.length, 1);
	assert.equal(toGuestFrames[0]![12], 0x08);
	assert.equal(toGuestFrames[0]![13], 0x06);
	assert.equal(toGuestFrames[0]![21], 2); // ARP reply opcode
	handle.close();
	stack.close();
});

test("wasys/unkernel and @wasys-dev/unkernel share @wasys-dev/core registry and default to wasys", async () => {
	const core = await import("@wasys-dev/core");
	const wasysUnkernel = await import("../dist/unkernel-node.js");
	const unkernelPkg = await import("@wasys-dev/unkernel");
	assert.equal(typeof wasysUnkernel.createKernel, "function");
	assert.equal(typeof unkernelPkg.createKernel, "function");
	const names = core.listBackends().map((b) => b.name);
	assert.ok(names.includes("wasys"));
	assert.ok(names.includes("unkernel"));
});

test("parseImageReference preserves optional http/https scheme", () => {
	assert.deepEqual(parseImageReference("http://127.0.0.1:5000/wasys/demo:v1"), {
		scheme: "http",
		registry: "127.0.0.1:5000",
		repository: "wasys/demo",
		reference: "v1",
		isDigest: false,
	});
	assert.deepEqual(parseImageReference("https://ghcr.io/wasys-dev/alpine:latest"), {
		scheme: "https",
		registry: "ghcr.io",
		repository: "wasys-dev/alpine",
		reference: "latest",
		isDigest: false,
	});
});

test("createKernel tracks block and net telemetry in vm.stats()", async () => {
	let guestRx: ((frame: Uint8Array) => void | PromiseLike<void>) | undefined;
	let blockStorage: { read(off: number, dst: Uint8Array): Promise<number>; write?(off: number, src: Uint8Array): Promise<number> } | undefined;
	const runtime: KernelRuntimeModule = {
		blockDevice(storage) {
			blockStorage = storage as typeof blockStorage;
			return { kind: "blk" };
		},
		ethernetNetwork() {
			return {
				addPort(receive) {
					guestRx = receive;
					return { async send() {}, close() {} };
				},
				close() {},
			};
		},
		ethernetDevice(network) {
			return { kind: "eth", network };
		},
		async bootMachine() {
			let resolveClosed!: () => void;
			const closed = new Promise<void>((r) => {
				resolveClosed = r;
			});
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream({ start(c) { c.close(); } }),
				closed,
				close() {
					resolveClosed();
				},
			};
		},
	};
	const stack = new NetStack({ backend: {} as never });
	const disk = {
		sectorSize: 512,
		sizeBytes: 4096,
		async read(_o: number, len: number) {
			return new Uint8Array(len).fill(7);
		},
		async write() {},
	};
	const vm = await createKernel({
		runtime,
		disks: [disk],
		net: stack as unknown as NonNullable<Parameters<typeof createKernel>[0]["net"]>,
	});
	await blockStorage!.read(0, new Uint8Array(512));
	await blockStorage!.write!(0, new Uint8Array(256));
	const arp = new Uint8Array(42);
	arp.fill(0xff, 0, 6);
	arp.set([0x52, 0x54, 0x00, 0x12, 0x34, 0x56], 6);
	arp.set([0x08, 0x06, 0x00, 0x01, 0x08, 0x00, 0x06, 0x04, 0x00, 0x01], 12);
	arp.set([0x52, 0x54, 0x00, 0x12, 0x34, 0x56, 10, 0, 2, 15], 22);
	arp.set([0, 0, 0, 0, 0, 0, 10, 0, 2, 2], 32);
	await guestRx?.(arp);

	const st = vm.stats();
	assert.deepEqual(st.block, { reads: 1, writes: 1, bytesRead: 512, bytesWritten: 256 });
	assert.equal(st.net?.txPackets, 1);
	assert.equal(st.net?.txBytes, 42);
	assert.equal(st.net?.rxPackets, 1);
	assert.ok((st.net?.rxBytes ?? 0) >= 42);
	await vm.stop();
	stack.close();
});

test("KernelInstance.snapshot() captures memory and round-trips through createKernel({ restore })", async () => {
	const mem1 = new WebAssembly.Memory({ initial: 1 });
	new Uint8Array(mem1.buffer).set([0xde, 0xad, 0xbe, 0xef], 64);
	const mem2 = new WebAssembly.Memory({ initial: 1 });
	const makeRuntime = (memory: WebAssembly.Memory): KernelRuntimeModule => ({
		async bootMachine() {
			let resolveClosed!: () => void;
			const closed = new Promise<void>((r) => {
				resolveClosed = r;
			});
			return {
				memory,
				bootConsole: new ReadableStream({ start(c) { c.close(); } }),
				closed,
				close() {
					resolveClosed();
				},
			};
		},
	});
	const vm1 = await createKernel({ runtime: makeRuntime(mem1), cpus: 2, memory64: false });
	const snap = await vm1.snapshot!();
	assert.equal(snap.version, 1);
	assert.equal(snap.cpus, 2);
	const decoded = decodeKernelSnapshot(encodeKernelSnapshot(snap));
	const vm2 = await createKernel({ runtime: makeRuntime(mem2), restore: decoded });
	assert.deepEqual([...new Uint8Array(mem2.buffer, 64, 4)], [0xde, 0xad, 0xbe, 0xef]);
	await vm1.stop();
	await vm2.stop();
});

test("WorkerKernel forwards refreshStats().block/.net and snapshot() over RPC", async () => {
	let blockStorage: { read(offset: number, buf: Uint8Array): Promise<number> } | undefined;
	let guestRx: ((frame: Uint8Array) => void | PromiseLike<void>) | undefined;
	const mem = new WebAssembly.Memory({ initial: 1 });
	new Uint8Array(mem.buffer).set([0xca, 0xfe, 0xba, 0xbe], 64);

	const runtime: KernelRuntimeModule = {
		blockDevice(storage) {
			blockStorage = storage as typeof blockStorage;
			return { kind: "blk" };
		},
		ethernetNetwork() {
			return {
				addPort(receive) {
					guestRx = receive;
					return { async send() {}, close() {} };
				},
				close() {},
			};
		},
		ethernetDevice(network) {
			return { kind: "eth", network };
		},
		async bootMachine() {
			let resolveClosed!: () => void;
			const closed = new Promise<void>((r) => {
				resolveClosed = r;
			});
			return {
				memory: mem,
				bootConsole: new ReadableStream({ start(c) { c.close(); } }),
				closed,
				close() {
					resolveClosed();
				},
			};
		},
	};

	const stack = new NetStack({ backend: {} as never });
	const disk = {
		sectorSize: 512,
		sizeBytes: 4096,
		async read(_o: number, len: number) {
			return new Uint8Array(len).fill(9);
		},
	};
	const transport = createInProcessWorkerTransport((opts) =>
		createKernel({
			...opts,
			runtime,
			disks: [disk],
			net: stack as unknown as NonNullable<Parameters<typeof createKernel>[0]["net"]>,
		}),
	);
	const worker = new WorkerKernel(transport);
	await worker.boot({ cpus: 1, memory64: false });

	await blockStorage!.read(0, new Uint8Array(512));
	const arp = new Uint8Array(42);
	arp.fill(0xff, 0, 6);
	arp.set([0x52, 0x54, 0x00, 0x12, 0x34, 0x56], 6);
	arp.set([0x08, 0x06, 0x00, 0x01, 0x08, 0x00, 0x06, 0x04, 0x00, 0x01], 12);
	arp.set([0x52, 0x54, 0x00, 0x12, 0x34, 0x56, 10, 0, 2, 15], 22);
	arp.set([0, 0, 0, 0, 0, 0, 10, 0, 2, 2], 32);
	await guestRx?.(arp);

	const st = await worker.refreshStats();
	assert.deepEqual(st.block, { reads: 1, writes: 0, bytesRead: 512, bytesWritten: 0 });
	assert.equal(st.net?.txPackets, 1);
	assert.equal(st.net?.txBytes, 42);
	assert.equal(st.net?.rxPackets, 1);

	const snap = await worker.snapshot();
	assert.equal(snap.version, 1);
	assert.deepEqual([...snap.memory.subarray(64, 68)], [0xca, 0xfe, 0xba, 0xbe]);

	await worker.stop();
	stack.close();
});

test("KernelInstance restore grows WebAssembly.Memory when snapshot exceeds initial pages", async () => {
	const mem1 = new WebAssembly.Memory({ initial: 2 });
	new Uint8Array(mem1.buffer).set([0x11, 0x22, 0x33, 0x44], 65536 + 16);
	const mem2 = new WebAssembly.Memory({ initial: 1, maximum: 4 });
	const makeRuntime = (memory: WebAssembly.Memory): KernelRuntimeModule => ({
		async bootMachine() {
			let resolveClosed!: () => void;
			const closed = new Promise<void>((r) => {
				resolveClosed = r;
			});
			return {
				memory,
				bootConsole: new ReadableStream({ start(c) { c.close(); } }),
				closed,
				close() {
					resolveClosed();
				},
			};
		},
	});
	const vm1 = await createKernel({ runtime: makeRuntime(mem1), cpus: 1, memory64: false });
	const snap = await vm1.snapshot!();
	const vm2 = await createKernel({ runtime: makeRuntime(mem2), restore: snap });
	assert.equal(mem2.buffer.byteLength, 2 * 65536);
	assert.deepEqual([...new Uint8Array(mem2.buffer, 65536 + 16, 4)], [0x11, 0x22, 0x33, 0x44]);
	await vm1.stop();
	await vm2.stop();
});

test("createKernel materializes NetStack for NetSpec (wisp) and boolean net:true", async () => {
	let guestRx: ((frame: Uint8Array) => void | PromiseLike<void>) | undefined;
	const txToGuest: Uint8Array[] = [];
	const runtime: KernelRuntimeModule = {
		ethernetNetwork() {
			return {
				addPort(receive) {
					guestRx = receive;
					return {
						async send(frame: Uint8Array) {
							txToGuest.push(new Uint8Array(frame));
						},
						close() {},
					};
				},
				close() {},
			};
		},
		ethernetDevice(network) {
			return { kind: "eth", network };
		},
		async bootMachine() {
			let resolveClosed!: () => void;
			const closed = new Promise<void>((r) => {
				resolveClosed = r;
			});
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream({ start(c) { c.close(); } }),
				closed,
				close() {
					resolveClosed();
				},
			};
		},
	};
	const vm = await createKernel({
		runtime,
		net: { kind: "net", backend: { kind: "wisp", servers: ["ws://127.0.0.1:9"] }, mtu: 1400 },
	});
	const arp = new Uint8Array(42);
	arp.fill(0xff, 0, 6);
	arp.set([0x52, 0x54, 0x00, 0x12, 0x34, 0x56], 6);
	arp.set([0x08, 0x06, 0x00, 0x01, 0x08, 0x00, 0x06, 0x04, 0x00, 0x01], 12);
	arp.set([0x52, 0x54, 0x00, 0x12, 0x34, 0x56, 10, 0, 2, 15], 22);
	arp.set([0, 0, 0, 0, 0, 0, 10, 0, 2, 2], 32);
	await guestRx?.(arp);
	assert.ok(txToGuest.length >= 1, "materialized NetStack should answer ARP");
	assert.equal(vm.stats().net.txPackets, 1);
	assert.equal(vm.stats().net.rxPackets, 1);
	await vm.stop();
});

test("createKernel unwraps { fs, readOnly } descriptor objects in Record opts.mounts", async () => {
	let capturedFs: { root: unknown; getattr(n: unknown): Promise<{ mode: number; size: bigint }>; lookup(p: unknown, name: string): Promise<unknown> } | undefined;
	const runtime: KernelRuntimeModule = {
		fileSystemDevice(fsArg) {
			capturedFs = fsArg as typeof capturedFs;
			return { kind: "fs" };
		},
		async bootMachine() {
			let resolveClosed!: () => void;
			const closed = new Promise<void>((r) => {
				resolveClosed = r;
			});
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream({ start(c) { c.close(); } }),
				closed,
				close() {
					resolveClosed();
				},
			};
		},
	};
	const hostFs = new MemFs({ "/hello.txt": new TextEncoder().encode("hi\n") });
	const vm = await createKernel({
		runtime,
		mounts: { "/mnt/host": { fs: hostFs, readOnly: false } } as unknown as NonNullable<Parameters<typeof createKernel>[0]["mounts"]>,
	});
	assert.ok(capturedFs);
	const rootAttr = await capturedFs.getattr(capturedFs.root);
	assert.equal(rootAttr.mode, 0o040755);
	const child = await capturedFs.lookup(capturedFs.root, "hello.txt");
	assert.ok(child);
	const fileAttr = await capturedFs.getattr(child);
	assert.equal(fileAttr.size, 3n);
	await vm.stop();
});

test("createKernel materializes NetSpec directBackend + policyBackend and answers ARP", async () => {
	let guestRx: ((frame: Uint8Array) => void | PromiseLike<void>) | undefined;
	const txToGuest: Uint8Array[] = [];
	const runtime: KernelRuntimeModule = {
		ethernetNetwork() {
			return {
				addPort(receive) {
					guestRx = receive;
					return {
						async send(frame: Uint8Array) {
							txToGuest.push(new Uint8Array(frame));
						},
						close() {},
					};
				},
				close() {},
			};
		},
		ethernetDevice(network) {
			return { kind: "eth", network };
		},
		async bootMachine() {
			let resolveClosed!: () => void;
			const closed = new Promise<void>((r) => {
				resolveClosed = r;
			});
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream({ start(c) { c.close(); } }),
				closed,
				close() {
					resolveClosed();
				},
			};
		},
	};
	const vm = await createKernel({
		runtime,
		net: { kind: "net", backend: { kind: "direct" }, policy: { allow: ["127.0.0.1"] }, hostLoopback: true } as unknown as NonNullable<Parameters<typeof createKernel>[0]["net"]>,
	});
	const arp = new Uint8Array(42);
	arp.fill(0xff, 0, 6);
	arp.set([0x52, 0x54, 0x00, 0x12, 0x34, 0x56], 6);
	arp.set([0x08, 0x06, 0x00, 0x01, 0x08, 0x00, 0x06, 0x04, 0x00, 0x01], 12);
	arp.set([0x52, 0x54, 0x00, 0x12, 0x34, 0x56, 10, 0, 2, 15], 22);
	arp.set([0, 0, 0, 0, 0, 0, 10, 0, 2, 2], 32);
	await guestRx?.(arp);
	assert.ok(txToGuest.length >= 1, "directBackend + policyBackend NetStack should answer ARP");
	assert.equal(vm.stats().net.txPackets, 1);
	assert.equal(vm.stats().net.rxPackets, 1);
	await vm.stop();
});

test("createKernel wires runtime.vsockDevice() to VsockHost and closes both vsockDev and ownedNetBackend on stop()", async () => {
	let vsockClosed = 0;
	let netBackendClosed = 0;
	let writtenToGuest: Uint8Array | undefined;
	const runtime: KernelRuntimeModule = {
		vsockDevice() {
			let accepted = false;
			return {
				async connect() {
					throw new Error("unused");
				},
				listen(_port: number) {
					return {
						async accept() {
							if (accepted) return null;
							accepted = true;
							let reads = 0;
							return {
								async read() {
									if (reads++ === 0) return new TextEncoder().encode("HELLO_VSOCK");
									return new Uint8Array(0);
								},
								async write(data: Uint8Array) {
									writtenToGuest = new Uint8Array(data);
								},
								close() {},
							};
						},
						close() {},
					};
				},
				close() {
					vsockClosed++;
				},
			};
		},
		ethernetNetwork() {
			return {
				addPort() {
					return { async send() {}, close() {} };
				},
				close() {},
			};
		},
		ethernetDevice(network) {
			return { kind: "eth", network };
		},
		async bootMachine() {
			let resolveClosed!: () => void;
			const closed = new Promise<void>((r) => {
				resolveClosed = r;
			});
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream({ start(c) { c.close(); } }),
				closed,
				close() {
					resolveClosed();
				},
			};
		},
	};
	const vm = await createKernel({
		runtime,
		vsock: true,
	});

	const received = await new Promise<string>((resolve) => {
		const listener = vm.vsock?.listen(4242, (conn) => {
			conn.onData((chunk) => {
				const text = new TextDecoder().decode(chunk);
				conn.write(new TextEncoder().encode(`ACK:${text}`));
				listener?.close();
				resolve(text);
			});
		});
	});
	assert.equal(received, "HELLO_VSOCK");
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(new TextDecoder().decode(writtenToGuest), "ACK:HELLO_VSOCK");
	assert.ok((vm.vsock?.stats().bytesRx ?? 0) > 0);
	assert.ok((vm.vsock?.stats().bytesTx ?? 0) > 0);

	await vm.stop();
	assert.equal(vsockClosed, 1);

	const netHandle = await bootWithRuntime(
		runtime,
		{
			net: {
				kind: "net",
				policy: { allow: ["127.0.0.1"] },
			} as unknown as NonNullable<Parameters<typeof createKernel>[0]["net"]>,
		},
		new MountManager(),
		createCodeArenaBridge(),
		() => {},
		() => {},
		{
			createNetBackend: () => ({
				connect() {
					throw new Error("unused");
				},
				async lookup() {
					return [];
				},
				close() {
					netBackendClosed++;
				},
			}),
		},
	);
	netHandle.close();
	assert.equal(netBackendClosed, 1);
});

test("VsockConnection exposes readable/writable/closed/reset compatible with CommandTable", async () => {
	const { VsockHost } = await import("../src/core/vsock.ts");
	const { CommandTable, encodeTtyFrame, TtyFrameParser } = await import("@wasys-dev/unkernel/core/internals");
	const host = new VsockHost();
	const table = new CommandTable(host as never, () => {});
	table.addAll([["echoarg", (c) => `CMD:${c.args.join(",")}`]]);

	const guestConn = await host.acceptFromGuest(1020);
	const writer = guestConn.writable.getWriter();
	await writer.write(encodeTtyFrame(10, new TextEncoder().encode("echoarg")));
	await writer.write(encodeTtyFrame(10, new TextEncoder().encode("ping42")));
	const startPayload = new Uint8Array(21);
	const dv = new DataView(startPayload.buffer);
	dv.setUint16(0, 1, true);
	startPayload[20] = 0x2f; // "/"
	await writer.write(encodeTtyFrame(1, startPayload));

	const parser = new TtyFrameParser();
	const reader = guestConn.readable.getReader();
	let dataText = "";
	let exitCode = -1;
	while (true) {
		const { value, done } = await reader.read();
		if (done) break;
		parser.push(value);
		for (let f = parser.next(); f; f = parser.next()) {
			if (f.type === 2) dataText += new TextDecoder().decode(f.payload);
			if (f.type === 4) exitCode = f.payload[1] ?? -1;
		}
	}
	await guestConn.closed;
	assert.equal(dataText, "CMD:ping42");
	assert.equal(exitCode, 0);
	table.shutdown();
	host.markClosed();
});

test("createKernel wires NetSpec.tunnel (NetTunnel) into NetStack", async () => {
	const tunneledPackets: Uint8Array[] = [];
	let guestRx: ((frame: Uint8Array) => void | PromiseLike<void>) | undefined;
	const runtime: KernelRuntimeModule = {
		ethernetNetwork() {
			return {
				addPort(receive) {
					guestRx = receive;
					return {
						async send() {},
						close() {},
					};
				},
				close() {},
			};
		},
		ethernetDevice(network) {
			return { kind: "eth", network };
		},
		async bootMachine() {
			let resolveClosed!: () => void;
			const closed = new Promise<void>((r) => {
				resolveClosed = r;
			});
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream({ start(c) { c.close(); } }),
				closed,
				close() {
					resolveClosed();
				},
			};
		},
	};
	const vm = await createKernel({
		runtime,
		net: {
			kind: "net",
			backend: { kind: "direct" },
			tunnel: {
				ipv4: 0x64400001, // 100.64.0.1
				routesIPv4: (dstIp: number) => dstIp === 0x64400002, // 100.64.0.2
				sendPacket(pkt: Uint8Array) {
					tunneledPackets.push(new Uint8Array(pkt));
					return true;
				},
				onPacket: null,
			},
		} as unknown as NonNullable<Parameters<typeof createKernel>[0]["net"]>,
	});
	// Ethernet (14B) + minimal IPv4 packet (20B) dst=100.64.0.2
	const frame = new Uint8Array(34);
	frame.set([0x52, 0x54, 0x00, 0x00, 0x00, 0x01, 0x52, 0x54, 0x00, 0x12, 0x34, 0x56, 0x08, 0x00], 0);
	frame[14] = 0x45;
	frame[17] = 20;
	frame.set([10, 0, 2, 15], 26);
	frame.set([100, 64, 0, 2], 30);
	await guestRx?.(frame);
	assert.equal(tunneledPackets.length, 1);
	assert.equal(tunneledPackets[0]?.byteLength, 20);
	await vm.stop();
});
