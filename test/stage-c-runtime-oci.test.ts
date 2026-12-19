import assert from "node:assert/strict";
import test from "node:test";

import {
	MemFs,
	adaptHostFsToKernelFS,
	createKernel,
	extractTarLayerToFs,
	parseImageReference,
	parseOciImageConfig,
	parseOciManifest,
	planBinaryExecution,
	planOciContainerBoot,
	prepareOciKernelOptions,
	pullAndPrepareOci,
	pullOciImage,
	selectOciPlatformDescriptor,
	type KernelRuntimeModule,
} from "../src/node.ts";

function makeUstarTar(entries: Array<{ name: string; type?: string; content?: Uint8Array }>): Uint8Array {
	const blocks: Uint8Array[] = [];
	const enc = new TextEncoder();

	for (const entry of entries) {
		const hdr = new Uint8Array(512);
		const nameBytes = enc.encode(entry.name);
		hdr.set(nameBytes.subarray(0, 100), 0);
		hdr.set(enc.encode("0000755\0"), 100);
		hdr.set(enc.encode("0000000\0"), 108);
		hdr.set(enc.encode("0000000\0"), 116);
		const data = entry.content ?? new Uint8Array(0);
		const sizeOct = data.byteLength.toString(8).padStart(11, "0") + "\0";
		hdr.set(enc.encode(sizeOct), 124);
		hdr.set(enc.encode("00000000000\0"), 136);
		hdr.set(enc.encode("        "), 148);
		hdr[156] = (entry.type ?? "0").charCodeAt(0);
		hdr.set(enc.encode("ustar\0"), 257);
		hdr.set(enc.encode("00"), 263);

		let sum = 0;
		for (let i = 0; i < 512; i++) sum += hdr[i]!;
		hdr.set(enc.encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
		blocks.push(hdr);

		if (data.byteLength > 0) {
			const padded = new Uint8Array(Math.ceil(data.byteLength / 512) * 512);
			padded.set(data);
			blocks.push(padded);
		}
	}
	blocks.push(new Uint8Array(1024));
	const total = blocks.reduce((acc, b) => acc + b.byteLength, 0);
	const out = new Uint8Array(total);
	let off = 0;
	for (const b of blocks) {
		out.set(b, off);
		off += b.byteLength;
	}
	return out;
}

test("Stage C: createKernel attaches @wasys-dev/kernel-compatible runtime adapter", async () => {
	const receivedInput: string[] = [];
	const bootLogs: string[] = [];
	const resized: Array<[number, number]> = [];
	let resolveClosed!: () => void;
	const closedPromise = new Promise<void>((r) => {
		resolveClosed = r;
	});
	const outputChunks: string[] = [];
	const dec = new TextDecoder();

	const mockRuntime: KernelRuntimeModule = {
		consoleDevice(input, output) {
			if (input && output) {
				const writer = output.getWriter();
				void (async () => {
					const reader = input.getReader();
					while (true) {
						const { done, value } = await reader.read();
						if (done) break;
						const txt = dec.decode(value);
						receivedInput.push(txt);
						await writer.write(new TextEncoder().encode(`echo:${txt}`));
					}
					writer.releaseLock();
				})();
			}
			return {
				resize(cols, rows) {
					resized.push([cols, rows]);
				},
			};
		},
		entropyDevice() {
			return { kind: "entropy" };
		},
		blockDevice(storage) {
			return { kind: "block", storage };
		},
		async bootMachine(options) {
			bootLogs.push(`cpus=${options.cpus},plugins=${options.plugins?.length ?? 0}`);
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("Linux-Wasm booting\n"));
						controller.close();
					},
				}),
				closed: closedPromise,
				close() {
					resolveClosed();
				},
			};
		},
	};

	const vm = await createKernel({
		runtime: mockRuntime,
		cpus: 2,
		cmdline: "console=hvc0 quiet",
		disks: [{ kind: "disk", path: "/tmp/disk.img" }],
		consoleSize: { cols: 100, rows: 30 },
		initcpio: new Uint8Array([1, 2, 3, 4]),
		onOutput: (bytes) => outputChunks.push(dec.decode(bytes)),
	});

	assert.deepEqual(bootLogs, ["cpus=2,plugins=3"]);
	vm.resize(120, 40);
	assert.deepEqual(resized, [
		[100, 30],
		[120, 40],
	]);
	vm.write("uname -a\n");
	await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual(receivedInput, ["uname -a\n"]);

	const exit = await vm.stop();
	assert.equal(exit.kind, "stopped");
	assert.equal(exit.code, 0);
	assert.ok(outputChunks.join("").includes("Linux-Wasm booting"));
	assert.ok(outputChunks.join("").includes("echo:uname -a"));
});

test("Stage C: OCI manifest/config parsing, multi-arch selection, and tar whiteouts", () => {
	const manifest = parseOciManifest(
		JSON.stringify({
			schemaVersion: 2,
			config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: "sha256:abc", size: 120 },
			layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: "sha256:def", size: 4096 }],
		}),
	);
	assert.equal(manifest.layers.length, 1);

	const picked = selectOciPlatformDescriptor(
		{
			schemaVersion: 2,
			manifests: [
				{ mediaType: "m", digest: "sha256:1", size: 1, platform: { os: "linux", architecture: "amd64" } },
				{ mediaType: "m", digest: "sha256:2", size: 1, platform: { os: "linux", architecture: "arm64" } },
			],
		},
		"arm64",
	);
	assert.equal(picked?.digest, "sha256:2");

	const cfg = parseOciImageConfig(
		JSON.stringify({
			architecture: "arm64",
			os: "linux",
			config: {
				Entrypoint: ["/bin/sh", "-c"],
				Cmd: ["echo hi"],
				Env: ["PATH=/usr/bin:/bin", "FOO=bar"],
				WorkingDir: "/app",
			},
		}),
	);
	const bootPlan = planOciContainerBoot(cfg);
	assert.equal(bootPlan.guestArch, "arm64");
	assert.deepEqual(bootPlan.argv, ["/bin/sh", "-c", "echo hi"]);
	assert.equal(bootPlan.env["FOO"], "bar");
	assert.equal(bootPlan.workdir, "/app");

	const fs = new MemFs({
		"/etc/old.conf": "old",
		"/var/cache/a.txt": "a",
		"/var/cache/b.txt": "b",
	});
	const enc = new TextEncoder();
	const tar = makeUstarTar([
		{ name: "etc/.wh.old.conf", content: new Uint8Array(0) },
		{ name: "etc/new.conf", content: enc.encode("new=1\n") },
		{ name: "var/cache/.wh..wh..opq", content: new Uint8Array(0) },
		{ name: "var/cache/c.txt", content: enc.encode("c") },
	]);
	const res = extractTarLayerToFs(tar, fs);
	assert.equal(res.whiteoutsApplied, 2);
	assert.throws(() => fs.stat("/etc/old.conf"));
	assert.equal(new TextDecoder().decode(fs.readFile("/etc/new.conf")), "new=1\n");
	assert.throws(() => fs.stat("/var/cache/a.txt"));
	assert.throws(() => fs.stat("/var/cache/b.txt"));
	assert.equal(new TextDecoder().decode(fs.readFile("/var/cache/c.txt")), "c");
});

test("Stage C: Rosetta-style planBinaryExecution routes Wasm vs cross-arch ELF", () => {
	const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
	const wasmPlan = planBinaryExecution(wasmBytes, "/bin/hello.wasm", ["--flag"]);
	assert.equal(wasmPlan.format, "wasm");
	assert.equal(wasmPlan.needsEmulation, false);
	assert.deepEqual(wasmPlan.argv, ["/bin/hello.wasm", "--flag"]);

	const arm64Elf = new Uint8Array(24);
	arm64Elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
	arm64Elf[18] = 183; // EM_AARCH64
	const arm64Plan = planBinaryExecution(arm64Elf, "/bin/bench_arm64", ["42"]);
	assert.equal(arm64Plan.format, "arm64");
	assert.equal(arm64Plan.needsEmulation, true);
	assert.deepEqual(arm64Plan.argv, ["/FEX", "--", "/bin/bench_arm64", "42"]);

	const binfmtPlan = planBinaryExecution(arm64Elf, "/bin/bench_arm64", ["42"], { binfmtMisc: true });
	assert.equal(binfmtPlan.needsEmulation, true);
	assert.deepEqual(binfmtPlan.argv, ["/bin/bench_arm64", "42"]);
});

test("Stage C: parseImageReference & pullOciImage handle 401 Bearer, multi-arch index, and gzip layers", async () => {
	assert.deepEqual(parseImageReference("alpine"), {
		registry: "registry-1.docker.io",
		repository: "library/alpine",
		reference: "latest",
		isDigest: false,
	});
	assert.deepEqual(parseImageReference("ghcr.io/wasys-dev/app:v1.2"), {
		registry: "ghcr.io",
		repository: "wasys-dev/app",
		reference: "v1.2",
		isDigest: false,
	});
	assert.deepEqual(parseImageReference("myreg:5000/org/img@sha256:deadbeef"), {
		registry: "myreg:5000",
		repository: "org/img",
		reference: "sha256:deadbeef",
		isDigest: true,
	});

	const tarLayer = makeUstarTar([
		{ name: "etc/os-release", content: new TextEncoder().encode("ID=alpine\n") },
		{ name: "app/run.sh", content: new TextEncoder().encode("#!/bin/sh\necho hi\n") },
	]);
	const gzippedLayer = new Uint8Array(
		await new Response(
			new Response(tarLayer).body!.pipeThrough(new CompressionStream("gzip")),
		).arrayBuffer(),
	);

	const indexJson = JSON.stringify({
		schemaVersion: 2,
		manifests: [
			{ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: "sha256:amd64", size: 100, platform: { os: "linux", architecture: "amd64" } },
			{ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: "sha256:arm64", size: 100, platform: { os: "linux", architecture: "arm64" } },
		],
	});
	const arm64ManifestJson = JSON.stringify({
		schemaVersion: 2,
		config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: "sha256:cfg1", size: 50 },
		layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: "sha256:layer1", size: gzippedLayer.byteLength }],
	});
	const cfgJson = JSON.stringify({
		architecture: "arm64",
		os: "linux",
		config: { Entrypoint: ["/bin/sh"], Cmd: ["-c", "echo ok"], WorkingDir: "/app", Env: ["PATH=/bin:/usr/bin"] },
	});

	const seenUrls: string[] = [];
	const mockFetch: typeof globalThis.fetch = async (input, init) => {
		const url = String(input);
		seenUrls.push(url);
		const auth = new Headers(init?.headers).get("authorization");
		if (url.startsWith("https://auth.example.test/token")) {
			return new Response(JSON.stringify({ token: "tok-123" }), { status: 200 });
		}
		if (auth !== "Bearer tok-123") {
			return new Response("unauthorized", {
				status: 401,
				headers: {
					"www-authenticate": 'Bearer realm="https://auth.example.test/token",service="registry",scope="repository:library/alpine:pull"',
				},
			});
		}
		if (url.endsWith("/manifests/3.21")) return new Response(indexJson, { status: 200 });
		if (url.endsWith("/manifests/sha256:arm64")) return new Response(arm64ManifestJson, { status: 200 });
		if (url.endsWith("/blobs/sha256:cfg1")) return new Response(cfgJson, { status: 200 });
		if (url.endsWith("/blobs/sha256:layer1")) return new Response(gzippedLayer, { status: 200 });
		return new Response("not found", { status: 404 });
	};

	const stages: string[] = [];
	const pulled = await pullOciImage("alpine:3.21", {
		arch: "arm64",
		fetch: mockFetch,
		onProgress: (p) => stages.push(p.stage),
	});

	assert.equal(pulled.layersPulled, 1);
	assert.equal(pulled.plan.guestArch, "arm64");
	assert.deepEqual(pulled.plan.argv, ["/bin/sh", "-c", "echo ok"]);
	assert.equal(pulled.plan.workdir, "/app");
	assert.equal(new TextDecoder().decode(pulled.fs.readFile("/etc/os-release")), "ID=alpine\n");
	assert.ok(stages.includes("auth"));
	assert.ok(stages.includes("layer"));
	assert.ok(seenUrls.some((u) => u.includes("/manifests/sha256:arm64")));

	const prepared = prepareOciKernelOptions(pulled, { cpus: 2 });
	assert.equal(prepared.cpus, 2);
	assert.equal(prepared.cmdline, "console=hvc0 quiet");
	assert.ok(prepared.mounts && !Array.isArray(prepared.mounts) && prepared.mounts["/"] === pulled.fs);

	const { pulled: pulled2, kernelOptions } = await pullAndPrepareOci("alpine:3.21", {
		arch: "arm64",
		fetch: mockFetch,
		kernelOptions: { cpus: 2, memoryMiB: 512 },
	});
	assert.equal(kernelOptions.memoryMiB, 512);
	assert.equal(new TextDecoder().decode(pulled2.fs.readFile("/etc/os-release")), "ID=alpine\n");
	const vm = await createKernel(kernelOptions);
	assert.equal(vm.stats().cpus, 2);
	await vm.stop();

	// Direct createKernel({ oci }) option
	const vmDirect = await createKernel({
		oci: {
			reference: "alpine:3.21",
			arch: "arm64",
			fetch: mockFetch,
		},
		cpus: 1,
	});
	assert.equal(vmDirect.cmdline, "console=hvc0 quiet");
	assert.equal(vmDirect.mounts.size, 1);
	const directRoot = vmDirect.mounts.get("/");
	assert.ok(directRoot);
	const directOsRel = await directRoot.fs.readFile("/etc/os-release");
	assert.equal(new TextDecoder().decode(directOsRel), "ID=alpine\n");
	await vmDirect.stop();
});

test("Stage C: runtime-adapter bridges framebufferPlugin flushes and inputDevice events", async () => {
	const sentInputBatches: Array<Array<{ type: number; code: number; value: number }>> = [];
	let fbCallbacks: { onRegister?: (info: { width: number; height: number }, state: unknown) => void; onFlush?: (rect: unknown, state: unknown) => void } | undefined;
	let resolveClosed!: () => void;
	const closed = new Promise<void>((r) => {
		resolveClosed = r;
	});

	const mockRuntime: KernelRuntimeModule = {
		framebufferPlugin(opts) {
			fbCallbacks = opts as typeof fbCallbacks;
			return { kind: "fb" };
		},
		inputDevice() {
			return {
				sendEvents(events: Array<{ type: number; code: number; value: number }>) {
					sentInputBatches.push(events);
				},
			};
		},
		async bootMachine() {
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream({
					start(c) {
						c.close();
					},
				}),
				closed,
				close: resolveClosed,
			};
		},
	};

	const receivedFrames: number[] = [];
	const vm = await createKernel({
		runtime: mockRuntime,
		display: { width: 2, height: 2 },
	});
	const unsub = (vm.display as { onFrame?: (cb: (f: { data: Uint8ClampedArray }) => void) => () => void })?.onFrame?.((f) => {
		receivedFrames.push(f.data[0]);
	});

	const pixels = new Uint8Array(16).fill(77);
	fbCallbacks?.onRegister?.({ width: 2, height: 2 }, { readPixels: () => pixels });
	pixels.fill(88);
	fbCallbacks?.onFlush?.({ x: 0, y: 0, width: 2, height: 2 }, { readPixels: () => pixels });

	assert.deepEqual(receivedFrames, [77, 88]);
	assert.equal(vm.frame()?.data[0], 88);

	vm.evdev?.key(30, true);
	vm.evdev?.mouseMove(5, -2);
	assert.equal(sentInputBatches.length, 2);
	assert.deepEqual(sentInputBatches[0], [
		{ type: 1, code: 30, value: 1 },
		{ type: 0, code: 0, value: 0 },
	]);
	assert.deepEqual(sentInputBatches[1], [
		{ type: 2, code: 0, value: 5 },
		{ type: 2, code: 1, value: -2 },
		{ type: 0, code: 0, value: 0 },
	]);

	unsub?.();
	await vm.stop();
});

test("Stage C: adaptHostFsToKernelFS supports CRUD and readOnly enforcement", async () => {
	const memfs = new MemFs({ "/hello.txt": new TextEncoder().encode("hello") });
	const fs = adaptHostFsToKernelFS(memfs, false);
	assert.equal(fs.root, "/");
	assert.equal(await fs.lookup("/", "hello.txt"), "/hello.txt");
	assert.equal(await fs.lookup("/", "missing.txt"), undefined);

	const attrs = await fs.getattr("/hello.txt");
	assert.equal(attrs.size, 5n);
	const handle = await fs.open!("/hello.txt");
	const slice = await fs.read!("/hello.txt", handle, 1n, 3);
	assert.equal(new TextDecoder().decode(slice), "ell");

	await fs.mkdir!("/", "sub");
	const created = await fs.create!("/sub", "a.txt");
	await fs.write!(created.node, created.handle, 0n, new TextEncoder().encode("abc"));
	await fs.write!(created.node, created.handle, 2n, new TextEncoder().encode("XYZ"));
	const readBack = await fs.read!(created.node, created.handle, 0n, 10);
	assert.equal(new TextDecoder().decode(readBack), "abXYZ");

	const entries = await fs.readdir!("/sub");
	assert.equal(entries.length, 1);
	assert.equal(entries[0].name, "a.txt");
	assert.equal(entries[0].type, "file");

	await fs.rename!("/sub", "a.txt", "/sub", "b.txt");
	assert.equal(await fs.lookup("/sub", "b.txt"), "/sub/b.txt");
	await fs.unlink!("/sub", "b.txt");
	assert.equal(await fs.lookup("/sub", "b.txt"), undefined);

	const roFs = adaptHostFsToKernelFS(memfs, true);
	assert.equal(roFs.create, undefined);
	assert.equal(roFs.write, undefined);
	const roAttr = await roFs.getattr("/hello.txt");
	assert.equal(roAttr.mode & 0o777, 0o444);
});

test("Stage C: runtime-adapter bridges gpuDevice onFlush and soundDevice onPcm", async () => {
	let gpuOnFlush: ((ev: { width?: number; height?: number; pixels?: Uint8Array }) => void) | undefined;
	let soundOnPcm: ((fmt: unknown, pcm: Uint8Array) => void) | undefined;
	let resolveClosed!: () => void;
	const closed = new Promise<void>((r) => {
		resolveClosed = r;
	});

	const mockRuntime: KernelRuntimeModule = {
		gpuDevice(opts) {
			gpuOnFlush = (opts as { onFlush?: typeof gpuOnFlush })?.onFlush;
			return { kind: "gpu" };
		},
		soundDevice(opts) {
			soundOnPcm = (opts as { onPcm?: typeof soundOnPcm })?.onPcm;
			return { kind: "sound" };
		},
		async bootMachine() {
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream({
					start(c) {
						c.close();
					},
				}),
				closed,
				close: resolveClosed,
			};
		},
	};

	const pcmChunks: number[] = [];
	const vm = await createKernel({
		runtime: mockRuntime,
		display: { width: 2, height: 2 },
		gpu: { backend: "webgl2" },
		sound: {
			onChunk: (pcm) => pcmChunks.push(pcm.byteLength),
		},
	});

	gpuOnFlush?.({ width: 2, height: 2, pixels: new Uint8Array(16).fill(55) });
	assert.equal(vm.gpu?.stats().framesRendered, 1);
	assert.equal(vm.frame()?.data[0], 55);

	soundOnPcm?.({}, new Uint8Array([1, 2, 3, 4]));
	assert.deepEqual(pcmChunks, [4]);
	assert.equal(vm.sound?.playing, true);

	await vm.stop();
});

test("Stage C: runtime-adapter bridges vsockDevice connect and listen", async () => {
	let resolveClosed!: () => void;
	const closed = new Promise<void>((r) => {
		resolveClosed = r;
	});
	const written: string[] = [];
	let rtClosed = false;

	const mockRuntime: KernelRuntimeModule = {
		vsockDevice() {
			return {
				async connect(port: number) {
					let readDone = false;
					return {
						async read() {
							if (readDone) return new Uint8Array(0);
							readDone = true;
							return new TextEncoder().encode(`pong:${port}`);
						},
						async write(data: Uint8Array) {
							written.push(new TextDecoder().decode(data));
						},
						close() {},
					};
				},
				listen(port: number) {
					let accepted = false;
					return {
						async accept() {
							if (accepted) return null;
							accepted = true;
							let readDone = false;
							return {
								async read() {
									if (readDone) return new Uint8Array(0);
									readDone = true;
									return new TextEncoder().encode(`guest:${port}`);
								},
								async write() {},
								close() {},
							};
						},
						close() {},
					};
				},
				close() {
					rtClosed = true;
				},
			};
		},
		async bootMachine() {
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream({
					start(c) {
						c.close();
					},
				}),
				closed,
				close: resolveClosed,
			};
		},
	};

	const vm = await createKernel({
		runtime: mockRuntime,
		vsock: true,
	});

	const received: string[] = [];
	const conn = await vm.vsock!.connect(2000);
	conn.onData((d) => received.push(new TextDecoder().decode(d)));
	conn.write(new TextEncoder().encode("ping"));
	await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual(written, ["ping"]);
	assert.deepEqual(received, ["pong:2000"]);
	assert.equal(vm.vsock!.stats().bytesTx, 4);
	assert.equal(vm.vsock!.stats().bytesRx, 9);

	const accepted: string[] = [];
	const listener = vm.vsock!.listen(3000, (c) => {
		c.onData((d) => accepted.push(new TextDecoder().decode(d)));
	});
	await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual(accepted, ["guest:3000"]);
	listener.close();

	await vm.stop();
	assert.equal(rtClosed, true);
});

test("Stage C: runtime-adapter creates ethernetNetwork for ethernetDevice and closes it", async () => {
	let netCreated = false;
	let netClosed = false;
	let passedNet: unknown;
	let resolveClosed!: () => void;
	const closed = new Promise<void>((r) => {
		resolveClosed = r;
	});

	const mockRuntime: KernelRuntimeModule = {
		ethernetNetwork() {
			netCreated = true;
			const net = {
				addPort() {
					return { async send() {}, close() {} };
				},
				close() {
					netClosed = true;
				},
			};
			return net;
		},
		ethernetDevice(network) {
			passedNet = network;
			return { kind: "eth" };
		},
		async bootMachine() {
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream({
					start(c) {
						c.close();
					},
				}),
				closed,
				close: resolveClosed,
			};
		},
	};

	const vm = await createKernel({
		runtime: mockRuntime,
		net: { kind: "direct" },
	});
	assert.equal(netCreated, true);
	assert.ok(passedNet);
	await vm.stop();
	assert.equal(netClosed, true);
});

test("Stage C: KernelInstance.exec and spawn route over vsockDevice TTY_PORT", async () => {
	const { encodeTtyFrame, TTY_DATA, TTY_EXIT, TTY_OPENED, TTY_PORT } = await import("@wasys-dev/unkernel/core/internals");
	let resolveClosed!: () => void;
	const closed = new Promise<void>((r) => {
		resolveClosed = r;
	});
	const mockRuntime: KernelRuntimeModule = {
		vsockDevice() {
			return {
				async connect(port: number) {
					assert.equal(port, TTY_PORT);
					const opened = new Uint8Array(14);
					opened[0] = 1;
					opened[2] = 1;
					opened[6] = 1;
					const frames = [
						encodeTtyFrame(TTY_OPENED, opened),
						encodeTtyFrame(TTY_DATA, new TextEncoder().encode(`tty:${port}`)),
						encodeTtyFrame(TTY_EXIT, Uint8Array.of(0, 0, 0)),
					];
					let idx = 0;
					return {
						async read() {
							if (idx >= frames.length) return new Uint8Array(0);
							return frames[idx++]!;
						},
						async write() {},
						close() {},
					};
				},
				listen() {
					return { async accept() { return null; }, close() {} };
				},
				close() {},
			};
		},
		async bootMachine() {
			return {
				memory: new WebAssembly.Memory({ initial: 1 }),
				bootConsole: new ReadableStream({ start(c) { c.close(); } }),
				closed,
				close: resolveClosed,
			};
		},
	};

	const vm = await createKernel({ runtime: mockRuntime, vsock: true });
	const res = await vm.exec("/bin/uname", ["-a"]);
	assert.equal(res.code, 0);
	assert.equal(res.stdout, `tty:${TTY_PORT}`);

	const pty = await vm.spawn("/bin/sh");
	const chunks: string[] = [];
	pty.onData((d) => chunks.push(new TextDecoder().decode(d)));
	const code = await pty.exited;
	assert.equal(code, 0);
	assert.equal(chunks.join(""), `tty:${TTY_PORT}`);

	await vm.stop();
});

test("Stage C: binfmt_misc registration helpers cover all 6 guest ELF architectures", async () => {
	const wasys = await import("../src/core/index.ts");
	const rules = wasys.buildAllBinfmtMiscRules({ fexPath: "/usr/bin/wafex", flags: "OCF" });
	assert.equal(rules.length, 6);
	const arm64 = wasys.buildBinfmtMiscRule("arm64");
	assert.equal(arm64.name, "wafex-arm64");
	assert.ok(arm64.magic.startsWith("\\x7fELF\\x02\\x01"));
	assert.ok(arm64.magic.endsWith("\\x02\\x00\\xb7\\x00"));
	assert.ok(arm64.mask.endsWith("\\xfe\\xff\\xff\\xff"));
	assert.equal(arm64.registration, `:wafex-arm64:M:0:${arm64.magic}:${arm64.mask}:/FEX:OCF`);

	const rv64 = wasys.buildBinfmtMiscRule("riscv64");
	const rv32 = wasys.buildBinfmtMiscRule("riscv32");
	assert.ok(rv64.magic.startsWith("\\x7fELF\\x02\\x01"));
	assert.ok(rv32.magic.startsWith("\\x7fELF\\x01\\x01"));
	assert.ok(rv64.magic.endsWith("\\xf3\\x00"));
	assert.ok(rv32.magic.endsWith("\\xf3\\x00"));

	const script = wasys.formatBinfmtMiscInitScript();
	assert.match(script, /mount -t binfmt_misc/);
	assert.match(script, /:wafex-x86_64:M:0:/);
	assert.match(script, /:wafex-arm32:M:0:/);
	assert.match(script, /\/proc\/sys\/fs\/binfmt_misc\/register/);
});
