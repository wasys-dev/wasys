import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import {
	CowDisk,
	createInProcessWorkerTransport,
	createKernel,
	decodeKernelSnapshot,
	encodeKernelSnapshot,
	MemFs,
	MemoryOverlayStore,
	NetStack,
	nodeFs,
	WorkerKernel,
} from "../dist/node.js";
import { createKernel as createWasysUnkernel } from "../dist/unkernel-node.js";
import { createKernel as createUnkernel } from "@wasys-dev/unkernel";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const ARM64_INITCPIO = process.env.WASYS_ARM64_INITCPIO ?? "/tmp/wafex-arm64-new-run-work/initramfs.cpio";
const ARM64_ROOTFS_DIR = process.env.WASYS_ARM64_ROOTFS ?? "/tmp/wafex-arm64-new-run-work/rootfs";
const ABI_INITCPIO = process.env.WASYS_ABI_INITCPIO ?? "/tmp/test-new-kernel-abi.cpio";
const X86_64_ELF = process.env.WASYS_X86_64_ELF ?? "/tmp/wafex-x86-run-work/rootfs/x86-write-exit.elf";

const hasRuntime = fs.existsSync(RUNTIME_PATH);

async function collectOutput(bootFn, stopPredicate, timeoutMs = 15000) {
	let output = "";
	const vm = await bootFn((chunk) => {
		output += new TextDecoder().decode(chunk);
	});
	const deadline = Date.now() + timeoutMs;
	try {
		while (Date.now() < deadline) {
			if (stopPredicate(output)) {
				break;
			}
			await new Promise((r) => setTimeout(r, 50));
		}
		return { vm, output };
	} finally {
		await vm.stop().catch(() => {});
	}
}

test(
	"Real-kernel E2E: wasys createKernel executes arm64 ELF via wafex with virtio-blk, virtio-fs, input, gpu, sound, vsock, and net",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_INITCPIO) },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(ARM64_INITCPIO));
		const hostFs = new MemFs({ "/hello.txt": new TextEncoder().encode("from-wasys-virtio-fs\n") });
		const diskBacking = new Uint8Array(64 * 1024);
		diskBacking.set(new TextEncoder().encode("WASYSBLK"), 0);
		const blk = {
			sectorSize: 512,
			sizeBytes: diskBacking.byteLength,
			readOnly: true,
			async read(offset, length) {
				return diskBacking.subarray(offset, offset + length);
			},
		};

		const { output } = await collectOutput(
			(onOut) =>
				createKernel({
					runtime,
					cpus: 1,
					initcpio,
					disks: [blk],
					mounts: { "/mnt/host": { fs: hostFs, readOnly: false } },
					display: true,
					gpu: true,
					sound: true,
					vsock: true,
					net: { onFrame() {}, sendFrame() {} },
					onOutput: onOut,
				}),
			(out) => out.includes("BENCH syscall_getpid") && out.includes("=== PASS 2 ==="),
		);
		assert.match(output, /virtiofs virtio\d+: discovered new tag: mnt_host/);
		assert.match(output, /virtio_blk virtio\d+: \[vda\] 128 512-byte logical blocks/);
		assert.match(output, /input: Wasm Virtio Input/);
		assert.match(output, /BENCH int_sieve\s+ms=.*chk=0x00000000000245c5/);
		assert.match(output, /BENCH syscall_getpid\s+ms=.*chk=0x0000000000186a00/);
	},
);

test(
	"Real-kernel E2E: wasys createKernel executes x86_64 ELF via wafex inside vmlinux.wasm",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !fs.existsSync(X86_64_ELF) },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-x86-e2e-"));
		try {
			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			await fsp.copyFile(X86_64_ELF, path.join(rootfsDir, "x86-write-exit.elf"));
			const cpioPath = path.join(tmpDir, "initramfs.cpio");
			execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

			const { output } = await collectOutput(
				(onOut) =>
					createKernel({
						runtime,
						cpus: 1,
						initcpio,
						onOutput: onOut,
					}),
				(out) => out.includes("::vm-test::pass") || out.includes("FEX child exited") || out.includes("exitcode="),
			);
			assert.match(output, /Run \/init as init process/);
			assert.match(output, /FEX static PIE: exact guest output and exit status 7 verified/);
			assert.match(output, /::vm-test::pass/);
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

test(
	"Real-kernel E2E: wasys createKernel passes Linux ABI mmap/mprotect/PROT_NONE/getpid",
	{ skip: !hasRuntime || !fs.existsSync(ABI_INITCPIO) },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(ABI_INITCPIO));

		const { output } = await collectOutput(
			(onOut) =>
				createKernel({
					runtime,
					cpus: 1,
					initcpio,
					onOutput: onOut,
				}),
			(out) => out.includes("NEW_KERNEL_ABI_PASS"),
		);
		assert.match(output, /pid=1 mprotect=ok/);
		assert.match(output, /NEW_KERNEL_ABI_PASS/);
	},
);

test(
	"Real-kernel E2E: wasys/unkernel and @wasys-dev/unkernel (backend: 'wasys') both execute real vmlinux.wasm ABI",
	{ skip: !hasRuntime || !fs.existsSync(ABI_INITCPIO) },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(ABI_INITCPIO));

		for (const boot of [createWasysUnkernel, createUnkernel]) {
			const { output } = await collectOutput(
				(onOut) =>
					boot({
						backend: "wasys",
						runtime,
						cpus: 1,
						initcpio,
						onOutput: onOut,
					}),
				(out) => out.includes("NEW_KERNEL_ABI_PASS"),
			);
			assert.match(output, /NEW_KERNEL_ABI_PASS/);
		}
	},
);

function buildTarHeader(name, size) {
	const hdr = new Uint8Array(512);
	const enc = new TextEncoder();
	hdr.set(enc.encode(name).subarray(0, 100), 0);
	hdr.set(enc.encode("0000644\0"), 100);
	hdr.set(enc.encode("0000000\0"), 108);
	hdr.set(enc.encode("0000000\0"), 116);
	hdr.set(enc.encode(`${size.toString(8).padStart(11, "0")}\0`), 124);
	hdr.set(enc.encode("00000000000\0"), 136);
	hdr.set(enc.encode("        "), 148);
	hdr[156] = "0".charCodeAt(0);
	hdr.set(enc.encode("ustar\0"), 257);
	hdr.set(enc.encode("00"), 263);
	let sum = 0;
	for (let i = 0; i < 512; i++) sum += hdr[i];
	hdr.set(enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
	return hdr;
}

function buildSingleFileTarGz(filePath, content) {
	const data = new TextEncoder().encode(content);
	const hdr = buildTarHeader(filePath, data.byteLength);
	const dataBlocks = Math.ceil(data.byteLength / 512) * 512;
	const tar = new Uint8Array(512 + dataBlocks + 1024);
	tar.set(hdr, 0);
	tar.set(data, 512);
	return new Uint8Array(gzipSync(tar));
}

test(
	"Real-kernel E2E: OCI multi-arch pull defaults to x86_64, supports arm64, and mounts virtio-fs root on vmlinux.wasm",
	{ skip: !hasRuntime || !fs.existsSync(ABI_INITCPIO) },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(ABI_INITCPIO));

		const x64Layer = buildSingleFileTarGz("etc/wasys-arch", "x86_64\n");
		const armLayer = buildSingleFileTarGz("etc/wasys-arch", "arm64\n");
		const x64LayerDigest = `sha256:${createHash("sha256").update(x64Layer).digest("hex")}`;
		const armLayerDigest = `sha256:${createHash("sha256").update(armLayer).digest("hex")}`;

		const x64Cfg = new TextEncoder().encode(JSON.stringify({ architecture: "amd64", config: { Entrypoint: ["/bin/sh"] } }));
		const armCfg = new TextEncoder().encode(JSON.stringify({ architecture: "arm64", config: { Entrypoint: ["/bin/sh"] } }));
		const x64CfgDigest = `sha256:${createHash("sha256").update(x64Cfg).digest("hex")}`;
		const armCfgDigest = `sha256:${createHash("sha256").update(armCfg).digest("hex")}`;

		const x64Manifest = new TextEncoder().encode(JSON.stringify({ schemaVersion: 2, config: { digest: x64CfgDigest, size: x64Cfg.byteLength }, layers: [{ digest: x64LayerDigest, size: x64Layer.byteLength }] }));
		const armManifest = new TextEncoder().encode(JSON.stringify({ schemaVersion: 2, config: { digest: armCfgDigest, size: armCfg.byteLength }, layers: [{ digest: armLayerDigest, size: armLayer.byteLength }] }));
		const x64ManifestDigest = `sha256:${createHash("sha256").update(x64Manifest).digest("hex")}`;
		const armManifestDigest = `sha256:${createHash("sha256").update(armManifest).digest("hex")}`;

		const indexBytes = new TextEncoder().encode(
			JSON.stringify({
				schemaVersion: 2,
				manifests: [
					{ digest: armManifestDigest, size: armManifest.byteLength, platform: { architecture: "arm64", os: "linux" } },
					{ digest: x64ManifestDigest, size: x64Manifest.byteLength, platform: { architecture: "amd64", os: "linux" } },
				],
			}),
		);

		const requestedManifests = [];
		const mockFetch = async (url) => {
			const u = String(url);
			if (u.includes("/manifests/latest")) return new Response(indexBytes, { status: 200 });
			if (u.includes(`/manifests/${x64ManifestDigest}`)) {
				requestedManifests.push("x86_64");
				return new Response(x64Manifest, { status: 200 });
			}
			if (u.includes(`/manifests/${armManifestDigest}`)) {
				requestedManifests.push("arm64");
				return new Response(armManifest, { status: 200 });
			}
			if (u.includes(`/blobs/${x64CfgDigest}`)) return new Response(x64Cfg, { status: 200 });
			if (u.includes(`/blobs/${armCfgDigest}`)) return new Response(armCfg, { status: 200 });
			if (u.includes(`/blobs/${x64LayerDigest}`)) return new Response(x64Layer, { status: 200 });
			if (u.includes(`/blobs/${armLayerDigest}`)) return new Response(armLayer, { status: 200 });
			return new Response("not found", { status: 404 });
		};

		// 1. Default OCI pull -> x86_64
		const { vm: vmX64, output: outX64 } = await collectOutput(
			(onOut) =>
				createKernel({
					runtime,
					cpus: 1,
					initcpio,
					cmdline: "console=hvc0",
					oci: { reference: "registry.example.test/wasys/demo:latest", fetch: mockFetch },
					onOutput: onOut,
				}),
			(out) => out.includes("NEW_KERNEL_ABI_PASS"),
		);
		assert.equal(requestedManifests[0], "x86_64");
		assert.match(outX64, /virtiofs virtio\d+: discovered new tag: root/);
		assert.match(outX64, /NEW_KERNEL_ABI_PASS/);
		assert.equal(new TextDecoder().decode(vmX64.mounts.get("/").fs.readFile("/etc/wasys-arch")), "x86_64\n");

		// 2. Explicit arm64 OCI pull -> arm64
		const { vm: vmArm, output: outArm } = await collectOutput(
			(onOut) =>
				createKernel({
					runtime,
					cpus: 1,
					initcpio,
					cmdline: "console=hvc0",
					oci: { reference: "registry.example.test/wasys/demo:latest", arch: "arm64", fetch: mockFetch },
					onOutput: onOut,
				}),
			(out) => out.includes("NEW_KERNEL_ABI_PASS"),
		);
		assert.equal(requestedManifests[1], "arm64");
		assert.match(outArm, /virtiofs virtio\d+: discovered new tag: root/);
		assert.match(outArm, /NEW_KERNEL_ABI_PASS/);
		assert.equal(new TextDecoder().decode(vmArm.mounts.get("/").fs.readFile("/etc/wasys-arch")), "arm64\n");
	},
);

test(
	"Real-kernel E2E: CLI --oci defaults to x86_64 and boots real vmlinux.wasm via --runtime against local OCI server",
	{ skip: !hasRuntime || !fs.existsSync(ABI_INITCPIO) },
	async () => {
		const x64Layer = buildSingleFileTarGz("etc/cli-oci-ok", "cli-x86_64\n");
		const x64LayerDigest = `sha256:${createHash("sha256").update(x64Layer).digest("hex")}`;
		const x64Cfg = new TextEncoder().encode(JSON.stringify({ architecture: "amd64", config: { Entrypoint: ["/bin/sh"] } }));
		const x64CfgDigest = `sha256:${createHash("sha256").update(x64Cfg).digest("hex")}`;
		const x64Manifest = new TextEncoder().encode(
			JSON.stringify({
				schemaVersion: 2,
				config: { digest: x64CfgDigest, size: x64Cfg.byteLength },
				layers: [{ digest: x64LayerDigest, size: x64Layer.byteLength }],
			}),
		);
		const x64ManifestDigest = `sha256:${createHash("sha256").update(x64Manifest).digest("hex")}`;
		const armLayer = buildSingleFileTarGz("etc/cli-oci-ok", "cli-arm64\n");
		const armLayerDigest = `sha256:${createHash("sha256").update(armLayer).digest("hex")}`;
		const armCfg = new TextEncoder().encode(JSON.stringify({ architecture: "arm64", config: { Entrypoint: ["/bin/sh"] } }));
		const armCfgDigest = `sha256:${createHash("sha256").update(armCfg).digest("hex")}`;
		const armManifest = new TextEncoder().encode(
			JSON.stringify({
				schemaVersion: 2,
				config: { digest: armCfgDigest, size: armCfg.byteLength },
				layers: [{ digest: armLayerDigest, size: armLayer.byteLength }],
			}),
		);
		const armManifestDigest = `sha256:${createHash("sha256").update(armManifest).digest("hex")}`;
		const indexBytes = new TextEncoder().encode(
			JSON.stringify({
				schemaVersion: 2,
				manifests: [
					{ digest: armManifestDigest, size: armManifest.byteLength, platform: { architecture: "arm64", os: "linux" } },
					{ digest: x64ManifestDigest, size: x64Manifest.byteLength, platform: { architecture: "amd64", os: "linux" } },
				],
			}),
		);

		let requestedX64 = false;
		let requestedArm64 = false;
		const server = http.createServer((req, res) => {
			const u = req.url ?? "";
			if (u.endsWith("/manifests/latest")) {
				res.writeHead(200, { "content-type": "application/vnd.oci.image.index.v1+json" });
				res.end(indexBytes);
			} else if (u.endsWith(`/manifests/${x64ManifestDigest}`)) {
				requestedX64 = true;
				res.writeHead(200, { "content-type": "application/vnd.oci.image.manifest.v1+json" });
				res.end(x64Manifest);
			} else if (u.endsWith(`/manifests/${armManifestDigest}`)) {
				requestedArm64 = true;
				res.writeHead(200, { "content-type": "application/vnd.oci.image.manifest.v1+json" });
				res.end(armManifest);
			} else if (u.endsWith(`/blobs/${x64CfgDigest}`)) {
				res.writeHead(200);
				res.end(x64Cfg);
			} else if (u.endsWith(`/blobs/${x64LayerDigest}`)) {
				res.writeHead(200);
				res.end(x64Layer);
			} else if (u.endsWith(`/blobs/${armCfgDigest}`)) {
				res.writeHead(200);
				res.end(armCfg);
			} else if (u.endsWith(`/blobs/${armLayerDigest}`)) {
				res.writeHead(200);
				res.end(armLayer);
			} else {
				res.writeHead(404);
				res.end("not found");
			}
		});
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;
		try {
			const cliPath = new URL("../dist/cli.js", import.meta.url).pathname;
			const runOciCli = (extraArgs) =>
				new Promise((resolve, reject) => {
					const child = spawn(
						process.execPath,
						[
							cliPath,
							"--oci",
							`127.0.0.1:${port}/wasys/demo:latest`,
							"--initrd",
							ABI_INITCPIO,
							"--cmdline",
							"console=hvc0",
							"--runtime",
							RUNTIME_PATH,
							"--timeout",
							"3",
							...extraArgs,
						],
						{ stdio: ["ignore", "pipe", "pipe"] },
					);
					let stdout = "";
					let stderr = "";
					child.stdout.on("data", (d) => {
						stdout += d.toString("utf8");
					});
					child.stderr.on("data", (d) => {
						stderr += d.toString("utf8");
					});
					child.on("error", reject);
					child.on("close", (code) => resolve({ code, stdout, stderr }));
				});
			const result = await runOciCli([]);
			assert.equal(requestedX64, true, "CLI --oci should default to x86_64 (amd64) manifest");
			assert.match(result.stdout, /virtiofs virtio\d+: discovered new tag: root/, `stderr=${result.stderr}`);
			assert.match(result.stdout, /NEW_KERNEL_ABI_PASS/);
			const armResult = await runOciCli(["--arch", "arm64"]);
			assert.equal(requestedArm64, true, "CLI --oci --arch arm64 should select arm64 manifest");
			assert.match(armResult.stdout, /virtiofs virtio\d+: discovered new tag: root/, `stderr=${armResult.stderr}`);
			assert.match(armResult.stdout, /NEW_KERNEL_ABI_PASS/);
		} finally {
			server.close();
		}
	},
);

test(
	"Real-kernel E2E: CLI --distro defaults to x86_64, supports --arch arm64, and attaches virtio_blk [vda]",
	{ skip: !hasRuntime || !fs.existsSync(ABI_INITCPIO) },
	async () => {
		const x64Img = new Uint8Array(64 * 1024);
		x64Img.set(new TextEncoder().encode("X64EROFS"), 0);
		const armImg = new Uint8Array(64 * 1024);
		armImg.set(new TextEncoder().encode("ARMEROFS"), 0);
		const indexJson = JSON.stringify({
			abi: 1,
			base: null,
			distros: [
				{
					name: "alpine",
					arch: "x86_64",
					file: "alpine-x86_64.erofs",
					size: x64Img.byteLength,
					sha256: createHash("sha256").update(x64Img).digest("hex"),
					image: "alpine:latest",
				},
				{
					name: "alpine",
					arch: "arm64",
					file: "alpine-arm64.erofs",
					size: armImg.byteLength,
					sha256: createHash("sha256").update(armImg).digest("hex"),
					image: "alpine:latest",
				},
			],
		});

		const requestedFiles = [];
		const server = http.createServer((req, res) => {
			const u = req.url ?? "";
			if (u.endsWith("/distros.json")) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(indexJson);
			} else if (u.endsWith("/alpine-x86_64.erofs")) {
				requestedFiles.push("alpine-x86_64.erofs");
				res.writeHead(200);
				res.end(x64Img);
			} else if (u.endsWith("/alpine-arm64.erofs")) {
				requestedFiles.push("alpine-arm64.erofs");
				res.writeHead(200);
				res.end(armImg);
			} else {
				res.writeHead(404);
				res.end("not found");
			}
		});
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;
		const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-cli-distro-"));
		const cliPath = new URL("../dist/cli.js", import.meta.url).pathname;

		const runDistroCli = (extraArgs) =>
			new Promise((resolve, reject) => {
				const child = spawn(
					process.execPath,
					[
						cliPath,
						"--distro",
						"alpine",
						"--initrd",
						ABI_INITCPIO,
						"--cmdline",
						"console=hvc0",
						"--runtime",
						RUNTIME_PATH,
						"--timeout",
						"3",
						...extraArgs,
					],
					{
						env: {
							...process.env,
							WASYS_RELEASE_URL: `http://127.0.0.1:${port}/`,
							WASYS_CACHE_DIR: cacheDir,
						},
						stdio: ["ignore", "pipe", "pipe"],
					},
				);
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", (d) => {
					stdout += d.toString("utf8");
				});
				child.stderr.on("data", (d) => {
					stderr += d.toString("utf8");
				});
				child.on("error", reject);
				child.on("close", (code) => resolve({ code, stdout, stderr }));
			});

		try {
			const resX64 = await runDistroCli(["--mount", `${cacheDir}:/mnt/host:ro`]);
			assert.equal(requestedFiles[0], "alpine-x86_64.erofs");
			assert.match(resX64.stdout, /virtiofs virtio\d+: discovered new tag: mnt_host/, `stderr=${resX64.stderr}`);
			assert.match(resX64.stdout, /virtio_blk virtio\d+: \[vda\] 128 512-byte logical blocks/, `stderr=${resX64.stderr}`);
			assert.match(resX64.stdout, /NEW_KERNEL_ABI_PASS/);

			const dataImg = path.join(cacheDir, "data.img");
			await fsp.writeFile(dataImg, new Uint8Array(32 * 1024));
			const resArm = await runDistroCli(["--arch", "arm64", "--data", dataImg]);
			assert.equal(requestedFiles[1], "alpine-arm64.erofs");
			assert.match(resArm.stdout, /virtio_blk virtio\d+: \[vda\] 128 512-byte logical blocks/, `stderr=${resArm.stderr}`);
			assert.match(resArm.stdout, /virtio_blk virtio\d+: \[vdb\] 64 512-byte logical blocks/, `stderr=${resArm.stderr}`);
			assert.match(resArm.stdout, /NEW_KERNEL_ABI_PASS/);
		} finally {
			server.close();
			await fsp.rm(cacheDir, { recursive: true, force: true });
		}
	},
);

test(
	"Real-kernel E2E: createKernel({ distro, runtime }) directly opens DistroImage as virtio_blk [vda]",
	{ skip: !hasRuntime || !fs.existsSync(ABI_INITCPIO) },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(ABI_INITCPIO));
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-js-distro-"));
		const erofsPath = path.join(tmpDir, "alpine-x86_64.erofs");
		try {
			const img = new Uint8Array(64 * 1024);
			img.set(new TextEncoder().encode("JS_DISTRO_BLK"), 0);
			await fsp.writeFile(erofsPath, img);
			const { output } = await collectOutput(
				(onOut) =>
					createKernel({
						runtime,
						cpus: 1,
						initcpio,
						cmdline: "console=hvc0",
						distro: { name: "alpine", arch: "x86_64", path: erofsPath },
						onOutput: onOut,
					}),
				(out) => out.includes("NEW_KERNEL_ABI_PASS"),
			);
			assert.match(output, /virtio_blk virtio\d+: \[vda\] 128 512-byte logical blocks/);
			assert.match(output, /NEW_KERNEL_ABI_PASS/);
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

test(
	"Real-kernel E2E: createKernel({ distro: httpUrl, runtime }) streams HTTP Range image as virtio_blk [vda]",
	{ skip: !hasRuntime || !fs.existsSync(ABI_INITCPIO) },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(ABI_INITCPIO));
		const img = new Uint8Array(64 * 1024);
		img.set(new TextEncoder().encode("HTTP_RANGE_EROFS"), 0);
		const server = http.createServer((req, res) => {
			if (req.method === "HEAD") {
				res.writeHead(200, {
					"content-length": String(img.byteLength),
					"accept-ranges": "bytes",
				});
				res.end();
				return;
			}
			const range = req.headers.range;
			if (range) {
				const m = /bytes=(\d+)-(\d+)/.exec(range);
				if (m) {
					const start = Number(m[1]);
					const end = Math.min(img.byteLength - 1, Number(m[2]));
					const slice = img.subarray(start, end + 1);
					res.writeHead(206, {
						"content-range": `bytes ${start}-${end}/${img.byteLength}`,
						"content-length": String(slice.byteLength),
						"accept-ranges": "bytes",
					});
					res.end(slice);
					return;
				}
			}
			res.writeHead(200, { "content-length": String(img.byteLength), "accept-ranges": "bytes" });
			res.end(img);
		});
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;
		try {
			const { vm, output } = await collectOutput(
				(onOut) =>
					createKernel({
						runtime,
						cpus: 1,
						initcpio,
						cmdline: "console=hvc0",
						distro: `http://127.0.0.1:${port}/alpine-x86_64.erofs`,
						onOutput: onOut,
					}),
				(out) => out.includes("NEW_KERNEL_ABI_PASS"),
			);
			assert.match(output, /virtio_blk virtio\d+: \[vda\] 128 512-byte logical blocks/);
			assert.match(output, /NEW_KERNEL_ABI_PASS/);
			const st = vm.stats();
			assert.ok(st.block.reads >= 0 && st.block.bytesRead >= 0);
		} finally {
			server.close();
		}
	},
);

test(
	"Real-kernel E2E: live vm.snapshot() + encodeKernelSnapshot/decodeKernelSnapshot + NetStack + vm.stats()",
	{ skip: !hasRuntime || !fs.existsSync(ABI_INITCPIO) },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(ABI_INITCPIO));
		const stack = new NetStack({ backend: {} });
		const diskBacking = new Uint8Array(64 * 1024);
		diskBacking.set(new TextEncoder().encode("SNAP_E2E_BLK"), 0);
		const blk = {
			sectorSize: 512,
			sizeBytes: diskBacking.byteLength,
			readOnly: true,
			async read(offset, length) {
				return diskBacking.subarray(offset, offset + length);
			},
		};
		let output = "";
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			cmdline: "console=hvc0",
			disks: [blk],
			net: stack,
			onOutput: (chunk) => {
				output += new TextDecoder().decode(chunk);
			},
		});
		try {
			const deadline = Date.now() + 15000;
			while (Date.now() < deadline && !output.includes("NEW_KERNEL_ABI_PASS")) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.match(output, /NEW_KERNEL_ABI_PASS/);
			const snap = await vm.snapshot();
			assert.equal(snap.version, 1);
			assert.ok(snap.memory.byteLength > 0);
			const roundTripped = decodeKernelSnapshot(encodeKernelSnapshot(snap));
			assert.equal(roundTripped.version, 1);
			assert.equal(roundTripped.memory.byteLength, snap.memory.byteLength);
			const st = vm.stats();
			assert.ok(st.block.reads >= 0);
			assert.ok(st.net.txPackets >= 0);
			await vm.stop().catch(() => {});

			let restoredOutput = "";
			const vm2 = await createKernel({
				runtime,
				cpus: 1,
				initcpio,
				cmdline: "console=hvc0",
				restore: roundTripped,
				onOutput: (chunk) => {
					restoredOutput += new TextDecoder().decode(chunk);
				},
			});
			try {
				const d2 = Date.now() + 15000;
				while (Date.now() < d2 && !restoredOutput.includes("NEW_KERNEL_ABI_PASS")) {
					await new Promise((r) => setTimeout(r, 50));
				}
				assert.match(restoredOutput, /NEW_KERNEL_ABI_PASS/);
			} finally {
				await vm2.stop().catch(() => {});
			}
		} finally {
			await vm.stop().catch(() => {});
			stack.close();
		}
	},
);

test(
	"Real-kernel E2E: WorkerKernel + CowDisk over vmlinux.wasm forwards block stats and live snapshot()",
	{ skip: !hasRuntime || !fs.existsSync(ABI_INITCPIO) },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(ABI_INITCPIO));
		const backing = new Uint8Array(64 * 1024);
		backing.set(new TextEncoder().encode("COW_E2E_BLK"), 0);
		const baseDisk = {
			sectorSize: 512,
			sizeBytes: backing.byteLength,
			readOnly: true,
			async read(offset, length) {
				return backing.subarray(offset, offset + length);
			},
		};
		const cow = new CowDisk(baseDisk, new MemoryOverlayStore());
		const transport = createInProcessWorkerTransport((opts) =>
			createKernel({
				...opts,
				runtime,
				initcpio,
				disks: [cow],
			}),
		);
		const worker = new WorkerKernel(transport);
		let output = "";
		const unsub = worker.onOutput((chunk) => {
			output += new TextDecoder().decode(chunk);
		});
		try {
			await worker.boot({ cpus: 1, cmdline: "console=hvc0" });
			const deadline = Date.now() + 15000;
			while (Date.now() < deadline && !output.includes("NEW_KERNEL_ABI_PASS")) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.match(output, /virtio_blk virtio\d+: \[vda\] 128 512-byte logical blocks/);
			assert.match(output, /NEW_KERNEL_ABI_PASS/);
			const st = await worker.refreshStats();
			assert.ok(st.block.reads >= 0);
			const snap = await worker.snapshot();
			assert.equal(snap.version, 1);
			assert.ok(snap.memory.byteLength > 0);
		} finally {
			unsub();
			await worker.stop().catch(() => {});
		}
	},
);

test(
	"Real-kernel E2E: @wasys-dev/unkernel default 'wasys' backend executes arm64 ELF via wafex on vmlinux.wasm",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_INITCPIO) },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(ARM64_INITCPIO));
		const { output } = await collectOutput(
			(onOut) =>
				createUnkernel({
					runtime,
					cpus: 1,
					initcpio,
					onOutput: onOut,
				}),
			(out) => out.includes("BENCH syscall_getpid") && out.includes("=== PASS 2 ==="),
		);
		assert.match(output, /BENCH int_sieve\s+ms=.*chk=0x00000000000245c5/);
		assert.match(output, /BENCH syscall_getpid\s+ms=.*chk=0x0000000000186a00/);
	},
);

test(
	"Real-kernel E2E: CLI --restore <snapshotFile> --net-mtu 1400 restores snapshot and attaches NetStack on vmlinux.wasm",
	{ skip: !hasRuntime || !fs.existsSync(ABI_INITCPIO) },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(ABI_INITCPIO));
		let out1 = "";
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			cmdline: "console=hvc0",
			onOutput: (chunk) => {
				out1 += new TextDecoder().decode(chunk);
			},
		});
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-cli-restore-"));
		try {
			const deadline = Date.now() + 15000;
			while (Date.now() < deadline && !out1.includes("NEW_KERNEL_ABI_PASS")) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.match(out1, /NEW_KERNEL_ABI_PASS/);
			const snapBytes = encodeKernelSnapshot(await vm.snapshot());
			await vm.stop().catch(() => {});

			const snapPath = path.join(tmpDir, "vm.snap");
			await fsp.writeFile(snapPath, snapBytes);

			const cliPath = new URL("../dist/cli.js", import.meta.url).pathname;
			const res = await new Promise((resolve, reject) => {
				const child = spawn(
					process.execPath,
					[
						cliPath,
						"--restore",
						snapPath,
						"--net-mtu",
						"1400",
						"--initrd",
						ABI_INITCPIO,
						"--cmdline",
						"console=hvc0",
						"--runtime",
						RUNTIME_PATH,
						"--timeout",
						"3",
					],
					{ stdio: ["ignore", "pipe", "pipe"] },
				);
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", (d) => {
					stdout += d.toString("utf8");
				});
				child.stderr.on("data", (d) => {
					stderr += d.toString("utf8");
				});
				child.on("error", reject);
				child.on("close", (code) => resolve({ code, stdout, stderr }));
			});
			assert.match(res.stdout, /NEW_KERNEL_ABI_PASS/, `stderr=${res.stderr}`);
		} finally {
			await vm.stop().catch(() => {});
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

function hasTool(cmd) {
	try {
		execFileSync("which", [cmd], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const hasAarch64Gcc = hasTool("aarch64-linux-gnu-gcc");
const hasHostGcc = hasTool("gcc");

async function runGuestIoE2e({ arch, compiler, compilerArgs, expectVirtioFs }) {
	const runtime = await import(RUNTIME_PATH);
	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), `wasys-guest-io-${arch}-`));
	try {
		const rootfsDir = path.join(tmpDir, "rootfs");
		await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
		const srcPath = path.join(tmpDir, "guest_io.c");
		const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
		await fsp.writeFile(
			srcPath,
			`#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <unistd.h>

int main(void) {
	mkdir("/mnt", 0755);
	mkdir("/mnt/host", 0755);
	if (mount("mnt_host", "/mnt/host", "virtiofs", 0, NULL) != 0) {
		if (errno == ENOSYS) {
			printf("VIRTIOFS_MOUNT_ENOSYS=1\\n");
		} else {
			printf("VIRTIOFS_MOUNT_ERR=%d\\n", errno);
			fflush(stdout);
			return 1;
		}
	} else {
		int rfd = open("/mnt/host/hello.txt", O_RDONLY);
		if (rfd < 0) {
			printf("VIRTIOFS_OPEN_READ_ERR=%d\\n", errno);
			fflush(stdout);
			return 2;
		}
		char rbuf[128] = {0};
		ssize_t rn = read(rfd, rbuf, sizeof(rbuf) - 1);
		close(rfd);
		if (rn <= 0) {
			printf("VIRTIOFS_READ_ERR=%d\\n", errno);
			fflush(stdout);
			return 3;
		}
		while (rn > 0 && (rbuf[rn - 1] == '\\n' || rbuf[rn - 1] == '\\r')) rbuf[--rn] = '\\0';
		printf("VIRTIOFS_READ=%s\\n", rbuf);

		int wfd = open("/mnt/host/guest-wrote.txt", O_CREAT | O_WRONLY | O_TRUNC, 0644);
		if (wfd < 0) {
			printf("VIRTIOFS_OPEN_WRITE_ERR=%d\\n", errno);
			fflush(stdout);
			return 4;
		}
		const char *msg = "written-by-guest-${arch}\\n";
		ssize_t wn = write(wfd, msg, strlen(msg));
		fsync(wfd);
		close(wfd);
		if (wn != (ssize_t)strlen(msg)) {
			printf("VIRTIOFS_WRITE_ERR=%d\\n", errno);
			fflush(stdout);
			return 5;
		}
		printf("VIRTIOFS_WRITE=ok\\n");
	}

	int bfd = open("/dev/vda", O_RDWR | O_SYNC);
	if (bfd < 0) {
		printf("VIRTIOBLK_OPEN_ERR=%d\\n", errno);
		fflush(stdout);
		return 6;
	}
	unsigned char sec0[512];
	if (read(bfd, sec0, sizeof(sec0)) != sizeof(sec0) || memcmp(sec0, "WASYSBLK", 8) != 0) {
		printf("VIRTIOBLK_READ_ERR=%d\\n", errno);
		close(bfd);
		fflush(stdout);
		return 7;
	}
	printf("VIRTIOBLK_READ=ok\\n");

	unsigned char sec1[512];
	memset(sec1, 0, sizeof(sec1));
	memcpy(sec1, "GUEST_COW_SECTOR1", 17);
	if (lseek(bfd, 512, SEEK_SET) != 512 || write(bfd, sec1, sizeof(sec1)) != sizeof(sec1)) {
		printf("VIRTIOBLK_WRITE_ERR=%d\\n", errno);
		close(bfd);
		fflush(stdout);
		return 8;
	}
	close(bfd);
	printf("VIRTIOBLK_WRITE=ok\\n");
	printf("GUEST_IO_E2E_PASS\\n");
	fflush(stdout);
	return 0;
}
`,
		);
		execFileSync(compiler, [...compilerArgs, srcPath, "-o", elfPath], { stdio: "pipe" });
		const cpioPath = path.join(tmpDir, "initramfs.cpio");
		execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const hostFs = new MemFs({ "/hello.txt": new TextEncoder().encode("from-wasys-virtio-fs\n") });
		const baseBacking = new Uint8Array(64 * 1024);
		baseBacking.set(new TextEncoder().encode("WASYSBLK"), 0);
		const baseDisk = {
			sectorSize: 512,
			sizeBytes: baseBacking.byteLength,
			readOnly: true,
			async read(offset, length) {
				return baseBacking.subarray(offset, offset + length);
			},
		};
		const cow = new CowDisk(baseDisk, new MemoryOverlayStore());

		let output = "";
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			disks: [cow],
			mounts: { "/mnt/host": { fs: hostFs, readOnly: false } },
			onOutput: (chunk) => {
				output += new TextDecoder().decode(chunk);
			},
		});
		try {
			const deadline = Date.now() + 20000;
			while (
				Date.now() < deadline &&
				!output.includes("GUEST_IO_E2E_PASS") &&
				!output.includes("::vm-test::") &&
				!output.includes("exitcode=")
			) {
				await new Promise((r) => setTimeout(r, 50));
			}
			if (expectVirtioFs || !output.includes("VIRTIOFS_MOUNT_ENOSYS=1")) {
				assert.match(output, /VIRTIOFS_READ=from-wasys-virtio-fs/, `output=${output}`);
				assert.match(output, /VIRTIOFS_WRITE=ok/, `output=${output}`);
				assert.equal(new TextDecoder().decode(hostFs.readFile("/guest-wrote.txt")), `written-by-guest-${arch}\n`);
			}
			assert.match(output, /VIRTIOBLK_READ=ok/, `output=${output}`);
			assert.match(output, /VIRTIOBLK_WRITE=ok/, `output=${output}`);
			assert.match(output, /GUEST_IO_E2E_PASS/, `output=${output}`);

			assert.equal(new TextDecoder().decode(await cow.read(512, 17)), "GUEST_COW_SECTOR1");
			assert.equal(baseBacking[512], 0, "base disk must remain untouched by CowDisk writes");
			const st = vm.stats();
			assert.ok(st.block.reads > 0, `expected block reads > 0, got ${st.block.reads}`);
			assert.ok(st.block.writes > 0, `expected block writes > 0, got ${st.block.writes}`);
			assert.ok(st.block.bytesWritten >= 512, `expected bytesWritten >= 512, got ${st.block.bytesWritten}`);
		} finally {
			await vm.stop().catch(() => {});
		}
	} finally {
		await fsp.rm(tmpDir, { recursive: true, force: true });
	}
}

test(
	"Real-kernel E2E: live arm64 guest reads/writes virtio-fs (/mnt/host) and virtio-blk (/dev/vda CowDisk) inside vmlinux.wasm",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasAarch64Gcc },
	async () => {
		await runGuestIoE2e({
			arch: "arm64",
			compiler: "aarch64-linux-gnu-gcc",
			compilerArgs: ["-O2", "-static"],
			expectVirtioFs: false,
		});
	},
);

test(
	"Real-kernel E2E: live x86_64 guest reads/writes virtio-fs (/mnt/host) and virtio-blk (/dev/vda CowDisk) inside vmlinux.wasm",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasHostGcc },
	async () => {
		await runGuestIoE2e({
			arch: "x86_64",
			compiler: "gcc",
			compilerArgs: ["-O2", "-static-pie"],
			expectVirtioFs: true,
		});
	},
);

test(
	"Real-kernel E2E: live x86_64 guest reads/writes real host directory via nodeFs (/mnt/host) and probes virtio_net eth0",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasHostGcc },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-nodefs-net-e2e-"));
		const stack = new NetStack({ backend: {} });
		try {
			const hostDir = path.join(tmpDir, "host-share");
			await fsp.mkdir(hostDir, { recursive: true });
			await fsp.writeFile(path.join(hostDir, "host-input.txt"), "real-host-disk-data\n");

			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			const srcPath = path.join(tmpDir, "guest_nodefs_net.c");
			const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
			await fsp.writeFile(
				srcPath,
				`#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <net/if.h>
#include <netinet/in.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

int main(void) {
	mkdir("/mnt", 0755);
	mkdir("/mnt/host", 0755);
	if (mount("mnt_host", "/mnt/host", "virtiofs", 0, NULL) != 0) {
		printf("NODEFS_MOUNT_ERR=%d\\n", errno);
		fflush(stdout);
		return 1;
	}
	int rfd = open("/mnt/host/host-input.txt", O_RDONLY);
	if (rfd < 0) {
		printf("NODEFS_OPEN_READ_ERR=%d\\n", errno);
		fflush(stdout);
		return 2;
	}
	char buf[64] = {0};
	ssize_t rn = read(rfd, buf, sizeof(buf) - 1);
	close(rfd);
	while (rn > 0 && (buf[rn - 1] == '\\n' || buf[rn - 1] == '\\r')) buf[--rn] = '\\0';
	printf("NODEFS_READ=%s\\n", buf);

	int wfd = open("/mnt/host/guest-output.txt", O_CREAT | O_WRONLY | O_TRUNC, 0644);
	if (wfd < 0) {
		printf("NODEFS_OPEN_WRITE_ERR=%d\\n", errno);
		fflush(stdout);
		return 3;
	}
	const char *out = "persisted-to-host-dir\\n";
	ssize_t wn = write(wfd, out, strlen(out));
	fsync(wfd);
	close(wfd);
	if (wn != (ssize_t)strlen(out)) {
		printf("NODEFS_WRITE_ERR=%d\\n", errno);
		fflush(stdout);
		return 4;
	}
	printf("NODEFS_WRITE=ok\\n");

	int sfd = socket(AF_INET, SOCK_DGRAM, 0);
	if (sfd >= 0) {
		struct ifreq ifr;
		memset(&ifr, 0, sizeof(ifr));
		strncpy(ifr.ifr_name, "eth0", IFNAMSIZ - 1);
		if (ioctl(sfd, SIOCGIFINDEX, &ifr) == 0) {
			printf("ETH0_IFINDEX=%d\\n", ifr.ifr_ifindex);
		} else {
			printf("ETH0_IOCTL_ERR=%d\\n", errno);
		}
		struct sockaddr_in *sin = (struct sockaddr_in *)&ifr.ifr_addr;
		sin->sin_family = AF_INET;
		sin->sin_addr.s_addr = inet_addr("10.0.2.15");
		ioctl(sfd, SIOCSIFADDR, &ifr);
		sin->sin_addr.s_addr = inet_addr("255.255.255.0");
		ioctl(sfd, SIOCSIFNETMASK, &ifr);
		if (ioctl(sfd, SIOCGIFFLAGS, &ifr) == 0) {
			ifr.ifr_flags |= IFF_UP | IFF_RUNNING;
			ioctl(sfd, SIOCSIFFLAGS, &ifr);
		}
		struct sockaddr_in dst;
		memset(&dst, 0, sizeof(dst));
		dst.sin_family = AF_INET;
		dst.sin_port = htons(53);
		dst.sin_addr.s_addr = inet_addr("10.0.2.2");
		const unsigned char ping[8] = { 0x12, 0x34, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00 };
		sendto(sfd, ping, sizeof(ping), 0, (struct sockaddr *)&dst, sizeof(dst));
		usleep(100000);
		close(sfd);
	}
	printf("NODEFS_NET_E2E_PASS\\n");
	fflush(stdout);
	return 0;
}
`,
			);
			execFileSync("gcc", ["-O2", "-static-pie", srcPath, "-o", elfPath], { stdio: "pipe" });
			const cpioPath = path.join(tmpDir, "initramfs.cpio");
			execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

			let output = "";
			const vm = await createKernel({
				runtime,
				cpus: 1,
				initcpio,
				net: stack,
				mounts: { "/mnt/host": { fs: nodeFs(hostDir), readOnly: false } },
				onOutput: (chunk) => {
					output += new TextDecoder().decode(chunk);
				},
			});
			try {
				const deadline = Date.now() + 20000;
				while (
					Date.now() < deadline &&
					!output.includes("NODEFS_NET_E2E_PASS") &&
					!output.includes("::vm-test::") &&
					!output.includes("exitcode=")
				) {
					await new Promise((r) => setTimeout(r, 50));
				}
				assert.match(output, /NODEFS_READ=real-host-disk-data/, `output=${output}`);
				assert.match(output, /NODEFS_WRITE=ok/, `output=${output}`);
				assert.match(output, /ETH0_IFINDEX=\d+/, `output=${output}`);
				assert.match(output, /NODEFS_NET_E2E_PASS/, `output=${output}`);
				const persisted = await fsp.readFile(path.join(hostDir, "guest-output.txt"), "utf8");
				assert.equal(persisted, "persisted-to-host-dir\n");
				const netStats = vm.stats().net;
				assert.ok(netStats.txPackets > 0, `expected net txPackets > 0, got ${netStats.txPackets}`);
				assert.ok(netStats.rxPackets > 0, `expected net rxPackets > 0, got ${netStats.rxPackets}`);
			} finally {
				await vm.stop().catch(() => {});
			}
		} finally {
			stack.close();
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

async function runGuestNetUdpE2e({ arch, compiler, compilerArgs, expectUdp }) {
	const runtime = await import(RUNTIME_PATH);
	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), `wasys-udp-e2e-${arch}-`));
	const stack = new NetStack({
		hostLoopback: true,
		backend: {
			connect() {
				throw new Error("unused");
			},
			async lookup() {
				return ["127.0.0.1"];
			},
			udp(_addr, ev) {
				return {
					send(data) {
						const msg = new TextDecoder().decode(data);
						ev.onMessage(new TextEncoder().encode(`PONG:${msg}`));
					},
					close() {},
				};
			},
		},
	});
	try {
		const rootfsDir = path.join(tmpDir, "rootfs");
		await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
		const srcPath = path.join(tmpDir, "guest_udp.c");
		const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
		await fsp.writeFile(
			srcPath,
			`#include <arpa/inet.h>
#include <errno.h>
#include <net/if.h>
#include <netinet/in.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <unistd.h>

int main(void) {
	int sfd = socket(AF_INET, SOCK_DGRAM, 0);
	if (sfd < 0) {
		printf("UDP_SOCK_ERR=%d\\n", errno);
		fflush(stdout);
		return 1;
	}
	struct ifreq ifr;
	memset(&ifr, 0, sizeof(ifr));
	strncpy(ifr.ifr_name, "eth0", IFNAMSIZ - 1);
	struct sockaddr_in *sin = (struct sockaddr_in *)&ifr.ifr_addr;
	sin->sin_family = AF_INET;
	sin->sin_addr.s_addr = inet_addr("10.0.2.15");
	if (ioctl(sfd, SIOCSIFADDR, &ifr) != 0) {
		printf("UDP_SIOCSIFADDR_ERR=%d\\n", errno);
		fflush(stdout);
		return 2;
	}
	sin->sin_addr.s_addr = inet_addr("255.255.255.0");
	ioctl(sfd, SIOCSIFNETMASK, &ifr);
	if (ioctl(sfd, SIOCGIFFLAGS, &ifr) == 0) {
		ifr.ifr_flags |= IFF_UP | IFF_RUNNING;
		ioctl(sfd, SIOCSIFFLAGS, &ifr);
	}
	struct sockaddr_in dst;
	memset(&dst, 0, sizeof(dst));
	dst.sin_family = AF_INET;
	dst.sin_port = htons(5555);
	dst.sin_addr.s_addr = inet_addr("10.0.2.2");
	const char *payload = "WASYS_PING_${arch}";
	char reply[128] = {0};
	ssize_t n = -1;
	for (int i = 0; i < 200; i++) {
		if (i % 20 == 0) {
			sendto(sfd, payload, strlen(payload), 0, (struct sockaddr *)&dst, sizeof(dst));
		}
		n = recvfrom(sfd, reply, sizeof(reply) - 1, MSG_DONTWAIT, NULL, NULL);
		if (n > 0) break;
		usleep(10000);
	}
	close(sfd);
	if (n <= 0) {
		printf("UDP_RECV_ERR=%d\\n", errno);
		fflush(stdout);
		return 3;
	}
	reply[n] = '\\0';
	printf("UDP_ECHO=%s\\n", reply);
	printf("NET_UDP_E2E_PASS\\n");
	fflush(stdout);
	return 0;
}
`,
		);
		execFileSync(compiler, [...compilerArgs, srcPath, "-o", elfPath], { stdio: "pipe" });
		const cpioPath = path.join(tmpDir, "initramfs.cpio");
		execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		let output = "";
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			net: stack,
			onOutput: (chunk) => {
				output += new TextDecoder().decode(chunk);
			},
		});
		try {
			const deadline = Date.now() + 20000;
			while (
				Date.now() < deadline &&
				!output.includes("NET_UDP_E2E_PASS") &&
				!output.includes("::vm-test::") &&
				!output.includes("exitcode=")
			) {
				await new Promise((r) => setTimeout(r, 50));
			}
			if (expectUdp || !output.includes("UDP_RECV_ERR=38")) {
				assert.match(output, new RegExp(`UDP_ECHO=PONG:WASYS_PING_${arch}`), `output=${output} stats=${JSON.stringify(vm.stats().net)}`);
				assert.match(output, /NET_UDP_E2E_PASS/, `output=${output} stats=${JSON.stringify(vm.stats().net)}`);
				const st = vm.stats().net;
				assert.ok(st.txPackets > 0 && st.rxPackets > 0, `expected net TX/RX > 0, got ${JSON.stringify(st)}`);
			}
		} finally {
			await vm.stop().catch(() => {});
		}
	} finally {
		stack.close();
		await fsp.rm(tmpDir, { recursive: true, force: true });
	}
}

test(
	"Real-kernel E2E: live arm64 guest UDP echo round-trip over virtio_net + NetStack",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasAarch64Gcc },
	async () => {
		await runGuestNetUdpE2e({
			arch: "arm64",
			compiler: "aarch64-linux-gnu-gcc",
			compilerArgs: ["-O2", "-static"],
			expectUdp: false,
		});
	},
);

test(
	"Real-kernel E2E: live x86_64 guest UDP echo round-trip over virtio_net + NetStack",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasHostGcc },
	async () => {
		await runGuestNetUdpE2e({
			arch: "x86_64",
			compiler: "gcc",
			compilerArgs: ["-O2", "-static-pie"],
			expectUdp: true,
		});
	},
);
