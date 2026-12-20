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
	directBackend,
	encodeKernelSnapshot,
	MemFs,
	MemoryOverlayStore,
	NetStack,
	nodeFs,
	policyBackend,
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
		const getpidMatch = output.match(/BENCH syscall_getpid\s+ms=\s*[\d.]+\s+chk=(0x[0-9a-fA-F]+)/);
		assert.ok(getpidMatch, "missing BENCH syscall_getpid checksum in output");
		const getpidChk = BigInt(getpidMatch[1]);
		assert.ok(getpidChk > 0n && getpidChk % 50000n === 0n, `unexpected syscall_getpid checksum: ${getpidMatch[1]}`);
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
			const snap = await vm.snapshot();
			assert.equal(snap.version, 1);
			assert.ok(snap.memory.byteLength > 0);
			const roundTripped = decodeKernelSnapshot(encodeKernelSnapshot(snap));
			assert.equal(roundTripped.version, 1);
			assert.equal(roundTripped.memory.byteLength, snap.memory.byteLength);
			const deadline = Date.now() + 15000;
			while (Date.now() < deadline && !output.includes("NEW_KERNEL_ABI_PASS")) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.match(output, /NEW_KERNEL_ABI_PASS/);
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
				disks: [blk],
				net: stack,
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
			const snap = await worker.snapshot();
			assert.equal(snap.version, 1);
			assert.ok(snap.memory.byteLength > 0);
			const deadline = Date.now() + 15000;
			while (Date.now() < deadline && !output.includes("NEW_KERNEL_ABI_PASS")) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.match(output, /virtio_blk virtio\d+: \[vda\] 128 512-byte logical blocks/);
			assert.match(output, /NEW_KERNEL_ABI_PASS/);
			const st = await worker.refreshStats();
			assert.ok(st.block.reads >= 0);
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
		const getpidMatch = output.match(/BENCH syscall_getpid\s+ms=\s*[\d.]+\s+chk=(0x[0-9a-fA-F]+)/);
		assert.ok(getpidMatch, "missing BENCH syscall_getpid checksum in output");
		const getpidChk = BigInt(getpidMatch[1]);
		assert.ok(getpidChk > 0n && getpidChk % 50000n === 0n, `unexpected syscall_getpid checksum: ${getpidMatch[1]}`);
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
			const snap = await vm.snapshot();
			assert.ok(snap.memory.byteLength > 0);
			const snapBytes = encodeKernelSnapshot(snap);
			const deadline = Date.now() + 15000;
			while (Date.now() < deadline && !out1.includes("NEW_KERNEL_ABI_PASS")) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.match(out1, /NEW_KERNEL_ABI_PASS/);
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

test(
	"Real-kernel E2E: live x86_64 guest DNS A-record + TCP HTTP GET via NetStack + directBackend + policyBackend",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasHostGcc },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-tcp-dns-e2e-"));
		const server = http.createServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("WASYS_TCP_HTTP_200_OK\n");
		});
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		const httpPort = typeof addr === "object" && addr ? addr.port : 0;

		const inner = directBackend();
		const stack = new NetStack({
			hostLoopback: true,
			backend: policyBackend(
				{
					...inner,
					async lookup(name) {
						return name === "wasys.test" ? ["10.11.12.13"] : ["127.0.0.1"];
					},
				},
				() => "allow",
			),
		});
		try {
			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			const srcPath = path.join(tmpDir, "guest_tcp_dns.c");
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
	int ufd = socket(AF_INET, SOCK_DGRAM, 0);
	struct ifreq ifr;
	memset(&ifr, 0, sizeof(ifr));
	strncpy(ifr.ifr_name, "eth0", IFNAMSIZ - 1);
	struct sockaddr_in *sin = (struct sockaddr_in *)&ifr.ifr_addr;
	sin->sin_family = AF_INET;
	sin->sin_addr.s_addr = inet_addr("10.0.2.15");
	ioctl(ufd, SIOCSIFADDR, &ifr);
	sin->sin_addr.s_addr = inet_addr("255.255.255.0");
	ioctl(ufd, SIOCSIFNETMASK, &ifr);
	if (ioctl(ufd, SIOCGIFFLAGS, &ifr) == 0) {
		ifr.ifr_flags |= IFF_UP | IFF_RUNNING;
		ioctl(ufd, SIOCSIFFLAGS, &ifr);
	}

	// Minimal DNS A query for "wasys.test" to 10.0.2.3:53
	const unsigned char dns_q[] = {
		0xab, 0xcd, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
		5, 'w', 'a', 's', 'y', 's', 4, 't', 'e', 's', 't', 0,
		0x00, 0x01, 0x00, 0x01
	};
	struct sockaddr_in dns_dst;
	memset(&dns_dst, 0, sizeof(dns_dst));
	dns_dst.sin_family = AF_INET;
	dns_dst.sin_port = htons(53);
	dns_dst.sin_addr.s_addr = inet_addr("10.0.2.3");
	unsigned char dns_r[256];
	ssize_t dn = -1;
	for (int i = 0; i < 150; i++) {
		if (i % 15 == 0) sendto(ufd, dns_q, sizeof(dns_q), 0, (struct sockaddr *)&dns_dst, sizeof(dns_dst));
		dn = recvfrom(ufd, dns_r, sizeof(dns_r), MSG_DONTWAIT, NULL, NULL);
		if (dn >= 4) break;
		usleep(10000);
	}
	close(ufd);
	if (dn < 16) {
		printf("DNS_ERR=%zd errno=%d\\n", dn, errno);
		fflush(stdout);
		return 1;
	}
	printf("DNS_A=%u.%u.%u.%u\\n", dns_r[dn - 4], dns_r[dn - 3], dns_r[dn - 2], dns_r[dn - 1]);

	// TCP HTTP GET to 10.0.2.2:${httpPort} -> host 127.0.0.1:${httpPort}
	int tfd = socket(AF_INET, SOCK_STREAM, 0);
	struct sockaddr_in tcp_dst;
	memset(&tcp_dst, 0, sizeof(tcp_dst));
	tcp_dst.sin_family = AF_INET;
	tcp_dst.sin_port = htons(${httpPort});
	tcp_dst.sin_addr.s_addr = inet_addr("10.0.2.2");
	if (connect(tfd, (struct sockaddr *)&tcp_dst, sizeof(tcp_dst)) != 0) {
		printf("TCP_CONNECT_ERR=%d\\n", errno);
		close(tfd);
		fflush(stdout);
		return 2;
	}
	const char *req = "GET /hello HTTP/1.0\\r\\nHost: localhost\\r\\n\\r\\n";
	write(tfd, req, strlen(req));
	char http_buf[512];
	size_t off = 0;
	for (;;) {
		ssize_t n = read(tfd, http_buf + off, sizeof(http_buf) - 1 - off);
		if (n <= 0) break;
		off += (size_t)n;
		if (off >= sizeof(http_buf) - 1) break;
	}
	http_buf[off] = '\\0';
	close(tfd);
	if (!strstr(http_buf, "WASYS_TCP_HTTP_200_OK")) {
		printf("TCP_HTTP_BAD=%s\\n", http_buf);
		fflush(stdout);
		return 3;
	}
	printf("TCP_HTTP=ok\\n");
	printf("NET_TCP_DNS_PASS\\n");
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
				onOutput: (chunk) => {
					output += new TextDecoder().decode(chunk);
				},
			});
			try {
				const deadline = Date.now() + 20000;
				while (
					Date.now() < deadline &&
					!output.includes("NET_TCP_DNS_PASS") &&
					!output.includes("::vm-test::") &&
					!output.includes("exitcode=")
				) {
					await new Promise((r) => setTimeout(r, 50));
				}
				assert.match(output, /DNS_A=10\.11\.12\.13/, `output=${output}`);
				assert.match(output, /TCP_HTTP=ok/, `output=${output}`);
				assert.match(output, /NET_TCP_DNS_PASS/, `output=${output}`);
				const st = vm.stats().net;
				assert.ok(st.txPackets > 0 && st.rxPackets > 0);
			} finally {
				await vm.stop().catch(() => {});
			}
		} finally {
			stack.close();
			server.close();
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

const hasMksquashfs = hasTool("mksquashfs");
const hasMkfsExt4 = hasTool("mkfs.ext4");

async function runFsMountE2E(arch) {
		const cc = arch === "arm64" ? "aarch64-linux-gnu-gcc" : "gcc";
		const runtime = await import(RUNTIME_PATH);
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), `wasys-sq-ext4-${arch}-e2e-`));
		try {
			const sqSrc = path.join(tmpDir, "sq-src");
			await fsp.mkdir(sqSrc, { recursive: true });
			await fsp.writeFile(path.join(sqSrc, "sq-hello.txt"), "from-squashfs\n");
			const sqPath = path.join(tmpDir, "sq.img");
			execFileSync("mksquashfs", [sqSrc, sqPath, "-noappend", "-quiet"]);
			const sqRaw = await fsp.readFile(sqPath);
			const sqPadded = new Uint8Array(Math.ceil(sqRaw.byteLength / 4096) * 4096);
			sqPadded.set(sqRaw);

			const ext4Src = path.join(tmpDir, "ext4-src");
			await fsp.mkdir(ext4Src, { recursive: true });
			await fsp.writeFile(path.join(ext4Src, "ext4-hello.txt"), "from-ext4\n");
			const ext4Path = path.join(tmpDir, "ext4.img");
			await fsp.writeFile(ext4Path, new Uint8Array(2 * 1024 * 1024));
			execFileSync("mkfs.ext4", ["-q", "-F", "-d", ext4Src, ext4Path]);
			const ext4Base = new Uint8Array(await fsp.readFile(ext4Path));
			const ext4BaseCopy = new Uint8Array(ext4Base);

			const sqDisk = {
				sectorSize: 512,
				sizeBytes: sqPadded.byteLength,
				readOnly: true,
				async read(offset, length) {
					return sqPadded.subarray(offset, offset + length);
				},
			};
			const ext4Disk = new CowDisk(
				{
					sectorSize: 512,
					sizeBytes: ext4Base.byteLength,
					readOnly: true,
					async read(offset, length) {
						return ext4Base.subarray(offset, offset + length);
					},
				},
				new MemoryOverlayStore(),
			);

			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			const srcPath = path.join(tmpDir, "guest_fs_mount.c");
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
	mkdir("/mnt/sq", 0755);
	mkdir("/mnt/ext4", 0755);

	if (mount("/dev/vda", "/mnt/sq", "squashfs", MS_RDONLY, NULL) != 0) {
		printf("SQUASHFS_MOUNT_ERR=%d\\n", errno);
		fflush(stdout);
		return 1;
	}
	int sfd = open("/mnt/sq/sq-hello.txt", O_RDONLY);
	if (sfd < 0) {
		printf("SQUASHFS_OPEN_ERR=%d\\n", errno);
		fflush(stdout);
		return 2;
	}
	char sbuf[64] = {0};
	ssize_t sn = read(sfd, sbuf, sizeof(sbuf) - 1);
	close(sfd);
	while (sn > 0 && (sbuf[sn - 1] == '\\n' || sbuf[sn - 1] == '\\r')) sbuf[--sn] = '\\0';
	printf("SQUASHFS_READ=%s\\n", sbuf);

	if (mount("/dev/vdb", "/mnt/ext4", "ext4", 0, NULL) != 0) {
		printf("EXT4_MOUNT_ERR=%d\\n", errno);
		fflush(stdout);
		return 3;
	}
	int erfd = open("/mnt/ext4/ext4-hello.txt", O_RDONLY);
	if (erfd < 0) {
		printf("EXT4_OPEN_ERR=%d\\n", errno);
		fflush(stdout);
		return 4;
	}
	char ebuf[64] = {0};
	ssize_t en = read(erfd, ebuf, sizeof(ebuf) - 1);
	close(erfd);
	while (en > 0 && (ebuf[en - 1] == '\\n' || ebuf[en - 1] == '\\r')) ebuf[--en] = '\\0';
	printf("EXT4_READ=%s\\n", ebuf);

	int ewfd = open("/mnt/ext4/guest-ext4.txt", O_CREAT | O_WRONLY | O_TRUNC, 0644);
	if (ewfd < 0) {
		printf("EXT4_WRITE_OPEN_ERR=%d\\n", errno);
		fflush(stdout);
		return 5;
	}
	const char *msg = "written-in-ext4\\n";
	ssize_t ewn = write(ewfd, msg, strlen(msg));
	fsync(ewfd);
	close(ewfd);
	if (ewn != (ssize_t)strlen(msg)) {
		printf("EXT4_WRITE_ERR=%d\\n", errno);
		fflush(stdout);
		return 6;
	}
	umount2("/mnt/ext4", 0);
	printf("EXT4_WRITE=ok\\n");
	printf("FS_MOUNT_E2E_PASS\\n");
	fflush(stdout);
	return 0;
}
`,
			);
			execFileSync(cc, ["-O2", "-static-pie", srcPath, "-o", elfPath], { stdio: "pipe" });
			const cpioPath = path.join(tmpDir, "initramfs.cpio");
			execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

			let output = "";
			const vm = await createKernel({
				runtime,
				cpus: 1,
				initcpio,
				disks: [sqDisk, ext4Disk],
				onOutput: (chunk) => {
					output += new TextDecoder().decode(chunk);
				},
			});
			try {
				const deadline = Date.now() + 20000;
				while (
					Date.now() < deadline &&
					!output.includes("FS_MOUNT_E2E_PASS") &&
					!output.includes("::vm-test::") &&
					!output.includes("exitcode=")
				) {
					await new Promise((r) => setTimeout(r, 50));
				}
				assert.match(output, /SQUASHFS_READ=from-squashfs/, `output=${output}`);
				assert.match(output, /EXT4_READ=from-ext4/, `output=${output}`);
				assert.match(output, /EXT4_WRITE=ok/, `output=${output}`);
				assert.match(output, /FS_MOUNT_E2E_PASS/, `output=${output}`);
				const st = vm.stats().block;
				assert.ok(st.reads > 0 && st.writes > 0, `expected block reads & writes > 0, got ${JSON.stringify(st)}`);
				assert.deepEqual(ext4Base, ext4BaseCopy, "base ext4 image must remain immutable under CowDisk");
			} finally {
				await vm.stop().catch(() => {});
			}
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
}

test(
	"Real-kernel E2E: live x86_64 guest mounts squashfs ([vda]) and RW ext4 CowDisk ([vdb]) inside vmlinux.wasm",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasHostGcc || !hasMksquashfs || !hasMkfsExt4 },
	async () => runFsMountE2E("x86_64"),
);

test(
	"Real-kernel E2E: live arm64 guest mounts squashfs ([vda]) and RW ext4 CowDisk ([vdb]) inside vmlinux.wasm",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasAarch64Gcc || !hasMksquashfs || !hasMkfsExt4 },
	async () => runFsMountE2E("arm64"),
);

test(
	"Real-kernel E2E: live x86_64 guest passes pipe2, fork/wait4, epoll+eventfd2, sigaction, and /dev/ptmx PTY inside vmlinux.wasm",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasHostGcc },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-posix-e2e-"));
		try {
			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			const srcPath = path.join(tmpDir, "guest_posix.c");
			const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
			await fsp.writeFile(
				srcPath,
				`#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

static volatile sig_atomic_t got_usr1 = 0;
static void on_usr1(int sig) {
	(void)sig;
	got_usr1 = 1;
}

int main(void) {
	// 1. pipe2 + fork + waitpid
	int pfd[2];
	if (pipe2(pfd, 0) != 0) {
		printf("PIPE_ERR=%d\\n", errno);
		return 1;
	}
	pid_t pid = fork();
	if (pid < 0) {
		printf("FORK_ERR=%d\\n", errno);
		return 2;
	}
	if (pid == 0) {
		close(pfd[0]);
		const char *msg = "PIPE_CHILD_OK";
		write(pfd[1], msg, strlen(msg));
		close(pfd[1]);
		_exit(42);
	}
	close(pfd[1]);
	char pbuf[32] = {0};
	ssize_t pn = read(pfd[0], pbuf, sizeof(pbuf) - 1);
	close(pfd[0]);
	int status = 0;
	if (waitpid(pid, &status, 0) != pid || !WIFEXITED(status) || WEXITSTATUS(status) != 42 || pn <= 0 || strcmp(pbuf, "PIPE_CHILD_OK") != 0) {
		printf("FORK_PIPE_FAIL status=0x%x pbuf=%s\\n", status, pbuf);
		return 3;
	}
	printf("FORK_PIPE=ok\\n");

	// 2. epoll_create1 + eventfd2
	int ep = epoll_create1(0);
	int efd = eventfd(1, EFD_NONBLOCK);
	if (ep < 0 || efd < 0) {
		printf("EPOLL_INIT_ERR=%d\\n", errno);
		return 4;
	}
	struct epoll_event ev = { .events = EPOLLIN, .data.fd = efd };
	if (epoll_ctl(ep, EPOLL_CTL_ADD, efd, &ev) != 0) {
		printf("EPOLL_CTL_ERR=%d\\n", errno);
		return 5;
	}
	struct epoll_event out_ev;
	if (epoll_wait(ep, &out_ev, 1, 1000) != 1 || out_ev.data.fd != efd) {
		printf("EPOLL_WAIT_ERR=%d\\n", errno);
		return 6;
	}
	uint64_t val = 0;
	if (read(efd, &val, sizeof(val)) != sizeof(val) || val != 1) {
		printf("EFD_READ_ERR=%llu\\n", (unsigned long long)val);
		return 7;
	}
	close(efd);
	close(ep);
	printf("EPOLL_EFD=ok\\n");

	// 3. sigaction + kill
	struct sigaction sa;
	memset(&sa, 0, sizeof(sa));
	sa.sa_handler = on_usr1;
	sigaction(SIGUSR1, &sa, NULL);
	kill(getpid(), SIGUSR1);
	if (!got_usr1) {
		printf("SIGNAL_ERR=0\\n");
		return 8;
	}
	printf("SIGNAL_USR1=ok\\n");

	// 4. /dev/ptmx + /dev/pts/<n> PTY
	int mfd = open("/dev/ptmx", O_RDWR | O_NOCTTY);
	if (mfd < 0) {
		printf("PTMX_OPEN_ERR=%d\\n", errno);
		return 9;
	}
	int unlock = 0;
	int ptyno = -1;
	if (ioctl(mfd, TIOCSPTLCK, &unlock) != 0 || ioctl(mfd, TIOCGPTN, &ptyno) != 0 || ptyno < 0) {
		printf("PTMX_IOCTL_ERR=%d\\n", errno);
		close(mfd);
		return 10;
	}
	char pts_path[64];
	snprintf(pts_path, sizeof(pts_path), "/dev/pts/%d", ptyno);
	int sfd = open(pts_path, O_RDWR | O_NOCTTY);
	if (sfd < 0) {
		printf("PTS_OPEN_ERR=%d path=%s\\n", errno, pts_path);
		close(mfd);
		return 11;
	}
	struct termios tio;
	if (tcgetattr(sfd, &tio) == 0) {
		cfmakeraw(&tio);
		tcsetattr(sfd, TCSANOW, &tio);
	}
	write(mfd, "PTY_OK", 6);
	char tbuf[16] = {0};
	ssize_t tn = read(sfd, tbuf, 6);
	close(sfd);
	close(mfd);
	if (tn != 6 || memcmp(tbuf, "PTY_OK", 6) != 0) {
		printf("PTY_READ_ERR=%zd\\n", tn);
		return 12;
	}
	printf("PTY_ECHO=ok\\n");
	printf("POSIX_SUITE_PASS\\n");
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
				onOutput: (chunk) => {
					output += new TextDecoder().decode(chunk);
				},
			});
			try {
				const deadline = Date.now() + 20000;
				while (
					Date.now() < deadline &&
					!output.includes("POSIX_SUITE_PASS") &&
					!output.includes("::vm-test::") &&
					!output.includes("exitcode=")
				) {
					await new Promise((r) => setTimeout(r, 50));
				}
				assert.match(output, /FORK_PIPE=ok/, `output=${output}`);
				assert.match(output, /EPOLL_EFD=ok/, `output=${output}`);
				assert.match(output, /SIGNAL_USR1=ok/, `output=${output}`);
				assert.match(output, /PTY_ECHO=ok/, `output=${output}`);
				assert.match(output, /POSIX_SUITE_PASS/, `output=${output}`);
			} finally {
				await vm.stop().catch(() => {});
			}
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

function startMockWispServer() {
	const encodeWsBinary = (payload) => {
		const len = payload.byteLength;
		if (len < 126) {
			const out = new Uint8Array(2 + len);
			out[0] = 0x82;
			out[1] = len;
			out.set(payload, 2);
			return out;
		}
		const out = new Uint8Array(4 + len);
		out[0] = 0x82;
		out[1] = 126;
		new DataView(out.buffer).setUint16(2, len, false);
		out.set(payload, 4);
		return out;
	};
	const makeWispPacket = (type, streamId, payload) => {
		const out = new Uint8Array(5 + (payload ? payload.byteLength : 0));
		out[0] = type;
		new DataView(out.buffer).setUint32(1, streamId, true);
		if (payload) out.set(payload, 5);
		return out;
	};

	const sockets = new Set();
	const server = http.createServer((_req, res) => {
		res.writeHead(426);
		res.end();
	});
	server.on("close", () => {
		for (const s of sockets) s.destroy();
		sockets.clear();
	});
	server.on("upgrade", (req, socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		const key = req.headers["sec-websocket-key"];
		if (typeof key !== "string") {
			socket.destroy();
			return;
		}
		const accept = createHash("sha1")
			.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
			.digest("base64");
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
		);
		const credit = new Uint8Array(4);
		new DataView(credit.buffer).setUint32(0, 32, true);
		socket.write(encodeWsBinary(makeWispPacket(0x03, 0, credit)));

		let buf = Buffer.alloc(0);
		socket.on("data", (chunk) => {
			buf = Buffer.concat([buf, chunk]);
			while (buf.length >= 2) {
				const opcode = buf[0] & 0x0f;
				const masked = (buf[1] & 0x80) !== 0;
				let len = buf[1] & 0x7f;
				let off = 2;
				if (len === 126) {
					if (buf.length < 4) return;
					len = buf.readUInt16BE(2);
					off = 4;
				} else if (len === 127) {
					if (buf.length < 10) return;
					len = Number(buf.readBigUInt64BE(2));
					off = 10;
				}
				const maskLen = masked ? 4 : 0;
				if (buf.length < off + maskLen + len) return;
				const mask = masked ? buf.subarray(off, off + 4) : null;
				const raw = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
				buf = buf.subarray(off + maskLen + len);
				if (mask) {
					for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i & 3];
				}
				if (opcode === 0x08) {
					socket.end();
					return;
				}
				if (opcode === 0x02 && raw.length >= 5) {
					const pktType = raw[0];
					const streamId = raw.readUInt32LE(1);
					if (pktType === 0x02) {
						const reply = new TextEncoder().encode("HTTP/1.0 200 OK\r\n\r\nWISP_TUNNEL_OK\n");
						socket.write(encodeWsBinary(makeWispPacket(0x02, streamId, reply)));
						socket.write(encodeWsBinary(makeWispPacket(0x04, streamId, Uint8Array.of(0x02))));
					}
				}
			}
		});
	});
	server.closeAll = () => {
		for (const s of sockets) s.destroy();
		sockets.clear();
		server.closeAllConnections?.();
		server.close();
	};
	return server;
}

async function runWispE2E(arch) {
		const cc = arch === "arm64" ? "aarch64-linux-gnu-gcc" : "gcc";
		const runtime = await import(RUNTIME_PATH);
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), `wasys-wisp-${arch}-e2e-`));
		const wispServer = startMockWispServer();
		await new Promise((resolve) => wispServer.listen(0, "127.0.0.1", resolve));
		const addr = wispServer.address();
		const wispPort = typeof addr === "object" && addr ? addr.port : 0;

		try {
			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			const srcPath = path.join(tmpDir, "guest_wisp.c");
			const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
			await fsp.writeFile(
				srcPath,
				`#include <arpa/inet.h>
#include <errno.h>
#include <net/if.h>
#include <net/route.h>
#include <netinet/in.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <unistd.h>

int main(void) {
	int sfd = socket(AF_INET, SOCK_DGRAM, 0);
	struct ifreq ifr;
	memset(&ifr, 0, sizeof(ifr));
	strncpy(ifr.ifr_name, "eth0", IFNAMSIZ - 1);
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
	int tfd = socket(AF_INET, SOCK_STREAM, 0);
	struct sockaddr_in dst;
	memset(&dst, 0, sizeof(dst));
	dst.sin_family = AF_INET;
	dst.sin_port = htons(8080);
	dst.sin_addr.s_addr = inet_addr("10.0.2.2");
	if (connect(tfd, (struct sockaddr *)&dst, sizeof(dst)) != 0) {
		printf("WISP_CONNECT_ERR=%d\\n", errno);
		close(tfd);
		fflush(stdout);
		return 1;
	}
	const char *req = "GET /wisp HTTP/1.0\\r\\n\\r\\n";
	write(tfd, req, strlen(req));
	char buf[256];
	size_t off = 0;
	for (;;) {
		ssize_t n = read(tfd, buf + off, sizeof(buf) - 1 - off);
		if (n <= 0) break;
		off += (size_t)n;
		if (off >= sizeof(buf) - 1) break;
	}
	buf[off] = '\\0';
	close(tfd);
	if (!strstr(buf, "WISP_TUNNEL_OK")) {
		printf("WISP_BAD=%s\\n", buf);
		fflush(stdout);
		return 2;
	}
	printf("WISP_E2E_PASS\\n");
	fflush(stdout);
	return 0;
}
`,
			);
			execFileSync(cc, ["-O2", "-static-pie", srcPath, "-o", elfPath], { stdio: "pipe" });
			const cpioPath = path.join(tmpDir, "initramfs.cpio");
			execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

			let output = "";
			const vm = await createKernel({
				runtime,
				cpus: 1,
				initcpio,
				net: { kind: "net", backend: { kind: "wisp", servers: [`ws://127.0.0.1:${wispPort}`] }, hostLoopback: true },
				onOutput: (chunk) => {
					output += new TextDecoder().decode(chunk);
				},
			});
			try {
				const deadline = Date.now() + 20000;
				while (
					Date.now() < deadline &&
					!output.includes("WISP_E2E_PASS") &&
					!output.includes("::vm-test::") &&
					!output.includes("exitcode=")
				) {
					await new Promise((r) => setTimeout(r, 50));
				}
				assert.match(output, /WISP_E2E_PASS/, `output=${output}`);
				const st = vm.stats().net;
				assert.ok(st.txPackets > 0 && st.rxPackets > 0);
			} finally {
				await vm.stop().catch(() => {});
			}
		} finally {
			wispServer.closeAll?.();
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
}

test(
	"Real-kernel E2E: live x86_64 guest TCP round-trip through NetSpec wispBackend over WebSocket",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasHostGcc },
	async () => runWispE2E("x86_64"),
);

test(
	"Real-kernel E2E: live arm64 guest TCP round-trip through NetSpec wispBackend over WebSocket",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasAarch64Gcc },
	async () => runWispE2E("arm64"),
);

test(
	"Real-kernel E2E: live arm64 guest passes pipe2, /dev/urandom, uname, clock_gettime, and /dev/ptmx PTY with display+gpu+sound+input",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasAarch64Gcc },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-arm64-posix-e2e-"));
		try {
			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			const srcPath = path.join(tmpDir, "guest_arm64_posix.c");
			const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
			await fsp.writeFile(
				srcPath,
				`#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/utsname.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

int main(void) {
	int pfd[2];
	if (pipe2(pfd, 0) != 0) {
		printf("ARM64_PIPE_ERR=%d\\n", errno);
		return 1;
	}
	const char *msg = "ARM64_PIPE";
	write(pfd[1], msg, strlen(msg));
	char pbuf[32] = {0};
	ssize_t pn = read(pfd[0], pbuf, sizeof(pbuf) - 1);
	close(pfd[0]);
	close(pfd[1]);
	if (pn <= 0 || strcmp(pbuf, "ARM64_PIPE") != 0) {
		printf("ARM64_PIPE_FAIL pn=%zd\\n", pn);
		return 2;
	}
	printf("ARM64_PIPE=ok\\n");
	fflush(stdout);

	int rfd = open("/dev/urandom", O_RDONLY);
	unsigned char rnd[16];
	if (rfd < 0 || read(rfd, rnd, sizeof(rnd)) != sizeof(rnd)) {
		printf("ARM64_RNG_ERR=%d\\n", errno);
		fflush(stdout);
		return 5;
	}
	close(rfd);
	printf("ARM64_RNG=ok\\n");
	fflush(stdout);

	int mfd = open("/dev/ptmx", O_RDWR | O_NOCTTY);
	int unlock = 0;
	int ptyno = -1;
	if (mfd < 0 || ioctl(mfd, TIOCSPTLCK, &unlock) != 0 || ioctl(mfd, TIOCGPTN, &ptyno) != 0 || ptyno < 0) {
		printf("ARM64_PTMX_ERR=%d\\n", errno);
		fflush(stdout);
		return 6;
	}
	char pts_path[64];
	snprintf(pts_path, sizeof(pts_path), "/dev/pts/%d", ptyno);
	int sfd = open(pts_path, O_RDWR | O_NOCTTY);
	if (sfd < 0) {
		printf("ARM64_PTS_ERR=%d\\n", errno);
		fflush(stdout);
		return 7;
	}
	struct termios tio;
	if (tcgetattr(sfd, &tio) == 0) {
		cfmakeraw(&tio);
		tcsetattr(sfd, TCSANOW, &tio);
	}
	write(mfd, "ARM_PTY", 7);
	char tbuf[16] = {0};
	ssize_t tn = read(sfd, tbuf, 7);
	close(sfd);
	close(mfd);
	if (tn != 7 || memcmp(tbuf, "ARM_PTY", 7) != 0) {
		printf("ARM64_PTY_ERR=%zd\\n", tn);
		fflush(stdout);
		return 8;
	}
	printf("ARM64_PTY=ok\\n");
	fflush(stdout);

	struct utsname uts;
	if (uname(&uts) != 0 || strcmp(uts.sysname, "Linux") != 0) {
		printf("ARM64_UNAME_ERR=%d\\n", errno);
		fflush(stdout);
		return 4;
	}
	struct timespec ts;
	if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
		printf("ARM64_CLOCK_ERR=%d\\n", errno);
		fflush(stdout);
		return 9;
	}
	printf("ARM64_UNAME=ok\\nARM64_CLOCK=ok\\n");
	fflush(stdout);

	printf("ARM64_POSIX_PTY_PASS\\n");
	fflush(stdout);
	return 0;
}
`,
			);
			execFileSync("aarch64-linux-gnu-gcc", ["-O2", "-static", srcPath, "-o", elfPath], { stdio: "pipe" });
			const cpioPath = path.join(tmpDir, "initramfs.cpio");
			execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

			let output = "";
			const vm = await createKernel({
				runtime,
				cpus: 1,
				initcpio,
				display: true,
				gpu: true,
				sound: true,
				onOutput: (chunk) => {
					output += new TextDecoder().decode(chunk);
				},
			});
			try {
				const deadline = Date.now() + 20000;
				while (
					Date.now() < deadline &&
					!output.includes("ARM64_POSIX_PTY_PASS") &&
					!output.includes("::vm-test::") &&
					!output.includes("exitcode=")
				) {
					await new Promise((r) => setTimeout(r, 50));
				}
				assert.match(output, /input: Wasm Virtio Input/, `output=${output}`);
				assert.match(output, /ARM64_PIPE=ok/, `output=${output}`);
				assert.match(output, /ARM64_RNG=ok/, `output=${output}`);
				assert.match(output, /ARM64_PTY=ok/, `output=${output}`);
				assert.match(output, /ARM64_UNAME=ok/, `output=${output}`);
				assert.match(output, /ARM64_CLOCK=ok/, `output=${output}`);
				assert.match(output, /ARM64_POSIX_PTY_PASS/, `output=${output}`);
				vm.evdev?.key(30, true);
				vm.evdev?.key(30, false);
				assert.ok(vm.gpu?.stats() !== undefined);
				assert.equal(vm.sound?.state.rate, 48000);
				assert.equal(vm.sound?.state.channels, 2);
			} finally {
				await vm.stop().catch(() => {});
			}
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

async function runVsockE2E(arch, { probeInput = false } = {}) {
	const runtime = await import(RUNTIME_PATH);
	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), `wasys-vsock-${arch}-`));
	try {
		const rootfsDir = path.join(tmpDir, "rootfs");
		await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
		const srcPath = path.join(tmpDir, `guest_vsock_${arch}.c`);
		const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
		await fsp.writeFile(
			srcPath,
			`#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#define AF_VSOCK_VAL 40
#define VMADDR_CID_HOST_VAL 2

struct sockaddr_vm_raw {
	uint16_t svm_family;
	uint16_t svm_reserved1;
	uint32_t svm_port;
	uint32_t svm_cid;
	uint8_t svm_zero[4];
};

int main(void) {
${probeInput ? `
	int ifd = open("/dev/input/event0", O_RDONLY | O_NONBLOCK);
	if (ifd >= 0) {
		printf("INPUT_EVENT0=ok\\n");
		close(ifd);
	} else {
		printf("INPUT_EVENT0_ERR=%d\\n", errno);
	}
	fflush(stdout);
` : ""}
	int fd = socket(AF_VSOCK_VAL, SOCK_STREAM, 0);
	if (fd < 0) {
		printf("VSOCK_SOCKET_ERR=%d\\n", errno);
		fflush(stdout);
		return 1;
	}
	struct sockaddr_vm_raw addr;
	memset(&addr, 0, sizeof(addr));
	addr.svm_family = AF_VSOCK_VAL;
	addr.svm_port = 4242;
	addr.svm_cid = VMADDR_CID_HOST_VAL;
	int rc = -1;
	for (int i = 0; i < 40; i++) {
		rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
		if (rc == 0) break;
		usleep(50000);
	}
	if (rc != 0) {
		printf("VSOCK_CONNECT_ERR=%d\\n", errno);
		fflush(stdout);
		close(fd);
		return 2;
	}
	const char *msg = "PING_VSOCK";
	if (write(fd, msg, strlen(msg)) != (ssize_t)strlen(msg)) {
		printf("VSOCK_WRITE_ERR=%d\\n", errno);
		fflush(stdout);
		close(fd);
		return 3;
	}
	char buf[64] = {0};
	ssize_t n = read(fd, buf, sizeof(buf) - 1);
	close(fd);
	if (n <= 0 || strcmp(buf, "PONG:PING_VSOCK") != 0) {
		printf("VSOCK_READ_BAD=%zd:%s\\n", n, buf);
		fflush(stdout);
		return 4;
	}
	printf("VSOCK_E2E_PASS\\n");
	fflush(stdout);
	return 0;
}
`,
		);
		const cc = arch === "arm64" ? "aarch64-linux-gnu-gcc" : "gcc";
		const flags = arch === "arm64" ? ["-O2", "-static"] : ["-O2", "-static-pie"];
		execFileSync(cc, [...flags, srcPath, "-o", elfPath], { stdio: "pipe" });
		const cpioPath = path.join(tmpDir, "initramfs.cpio");
		execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		let output = "";
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			vsock: true,
			...(probeInput ? { display: true } : {}),
			onOutput: (chunk) => {
				output += new TextDecoder().decode(chunk);
			},
		});
		const listener = vm.vsock?.listen(4242, (conn) => {
			conn.onData((chunk) => {
				const text = new TextDecoder().decode(chunk);
				conn.write(new TextEncoder().encode(`PONG:${text}`));
			});
		});
		try {
			const deadline = Date.now() + 20000;
			while (
				Date.now() < deadline &&
				!output.includes("VSOCK_E2E_PASS") &&
				!output.includes("::vm-test::") &&
				!output.includes("exitcode=")
			) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.match(output, /VSOCK_E2E_PASS/, `output=${output}`);
			if (probeInput) {
				assert.match(output, /INPUT_EVENT0=ok/, `output=${output}`);
			}
			const st = vm.vsock?.stats();
			assert.ok(st && st.bytesTx > 0 && st.bytesRx > 0, `vsock stats=${JSON.stringify(st)}`);
		} finally {
			listener?.close();
			await vm.stop().catch(() => {});
		}
	} finally {
		await fsp.rm(tmpDir, { recursive: true, force: true });
	}
}

test(
	"Real-kernel E2E: live arm64 guest round-trips data with host over AF_VSOCK (virtio_vsock)",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasAarch64Gcc },
	async () => runVsockE2E("arm64"),
);

test(
	"Real-kernel E2E: live x86_64 guest round-trips data with host over AF_VSOCK (virtio_vsock) and probes /dev/input/event0",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) },
	async () => runVsockE2E("x86_64", { probeInput: true }),
);

async function runVsockHostConnectE2E(arch) {
	const runtime = await import(RUNTIME_PATH);
	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), `wasys-vsock-accept-${arch}-`));
	try {
		const rootfsDir = path.join(tmpDir, "rootfs");
		await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
		const srcPath = path.join(tmpDir, `guest_vsock_srv_${arch}.c`);
		const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
		await fsp.writeFile(
			srcPath,
			`#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#define AF_VSOCK_VAL 40
#define VMADDR_CID_ANY_VAL 0xffffffffU

struct sockaddr_vm_raw {
	uint16_t svm_family;
	uint16_t svm_reserved1;
	uint32_t svm_port;
	uint32_t svm_cid;
	uint8_t svm_zero[4];
};

int main(void) {
	int lfd = socket(AF_VSOCK_VAL, SOCK_STREAM, 0);
	if (lfd < 0) {
		printf("VSOCK_SRV_SOCK_ERR=%d\\n", errno);
		fflush(stdout);
		return 1;
	}
	struct sockaddr_vm_raw addr;
	memset(&addr, 0, sizeof(addr));
	addr.svm_family = AF_VSOCK_VAL;
	addr.svm_port = 5050;
	addr.svm_cid = VMADDR_CID_ANY_VAL;
	if (bind(lfd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
		printf("VSOCK_SRV_BIND_ERR=%d\\n", errno);
		fflush(stdout);
		close(lfd);
		return 2;
	}
	if (listen(lfd, 1) != 0) {
		printf("VSOCK_SRV_LISTEN_ERR=%d\\n", errno);
		fflush(stdout);
		close(lfd);
		return 3;
	}
	printf("VSOCK_LISTEN_READY\\n");
	fflush(stdout);

	int cfd = accept(lfd, NULL, NULL);
	if (cfd < 0) {
		printf("VSOCK_SRV_ACCEPT_ERR=%d\\n", errno);
		fflush(stdout);
		close(lfd);
		return 4;
	}
	char buf[64] = {0};
	ssize_t n = read(cfd, buf, sizeof(buf) - 1);
	if (n <= 0 || strcmp(buf, "HOST_PING") != 0) {
		printf("VSOCK_SRV_READ_BAD=%zd:%s\\n", n, buf);
		fflush(stdout);
		close(cfd);
		close(lfd);
		return 5;
	}
	const char *reply = "GUEST_PONG:HOST_PING";
	write(cfd, reply, strlen(reply));
	close(cfd);
	close(lfd);
	printf("VSOCK_HOST_CONNECT_PASS\\n");
	fflush(stdout);
	return 0;
}
`,
		);
		const cc = arch === "arm64" ? "aarch64-linux-gnu-gcc" : "gcc";
		const flags = arch === "arm64" ? ["-O2", "-static"] : ["-O2", "-static-pie"];
		execFileSync(cc, [...flags, srcPath, "-o", elfPath], { stdio: "pipe" });
		const cpioPath = path.join(tmpDir, "initramfs.cpio");
		execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		let output = "";
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			vsock: true,
			onOutput: (chunk) => {
				output += new TextDecoder().decode(chunk);
			},
		});
		try {
			const deadline = Date.now() + 20000;
			let conn;
			while (Date.now() < deadline && !output.includes("::vm-test::") && !output.includes("exitcode=")) {
				try {
					conn = await vm.vsock.connect(5050);
					break;
				} catch {
					await new Promise((r) => setTimeout(r, 200));
				}
			}
			assert.ok(conn, `expected vm.vsock.connect(5050) to succeed; output=${output}`);

			const replyPromise = new Promise((resolve) => {
				conn.onData((chunk) => resolve(new TextDecoder().decode(chunk)));
			});
			conn.write(new TextEncoder().encode("HOST_PING"));
			const reply = await replyPromise;
			assert.equal(reply, "GUEST_PONG:HOST_PING");
			conn.close();

			const doneDeadline = Date.now() + 10000;
			while (
				Date.now() < doneDeadline &&
				!output.includes("VSOCK_HOST_CONNECT_PASS") &&
				!output.includes("::vm-test::") &&
				!output.includes("exitcode=")
			) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.match(output, /VSOCK_HOST_CONNECT_PASS/, `output=${output}`);
		} finally {
			await vm.stop().catch(() => {});
		}
	} finally {
		await fsp.rm(tmpDir, { recursive: true, force: true });
	}
}

test(
	"Real-kernel E2E: host vm.vsock.connect() reaches listening x86_64 guest over AF_VSOCK",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) },
	async () => runVsockHostConnectE2E("x86_64"),
);

test(
	"Real-kernel E2E: createKernel({ cpus: 2 }) boots SMP vmlinux.wasm and executes arm64 guest",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_INITCPIO) },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const initcpio = new Uint8Array(await fsp.readFile(ARM64_INITCPIO));
		let output = "";
		const vm = await createKernel({
			runtime,
			cpus: 2,
			initcpio,
			onOutput: (chunk) => {
				output += new TextDecoder().decode(chunk);
			},
		});
		try {
			const deadline = Date.now() + 20000;
			while (Date.now() < deadline && !output.includes("BENCH syscall_getpid") && !output.includes("::vm-test::")) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.match(output, /Core count: 2/, `output=${output}`);
			assert.match(output, /Hello from cpu 1!/, `output=${output}`);
			assert.match(output, /Brought up 1 node, 2 CPUs/, `output=${output}`);
			assert.match(output, /BENCH int_sieve/, `output=${output}`);
			assert.equal(vm.stats().cpus, 2);
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

async function runHostCommandE2E(arch) {
	const runtime = await import(RUNTIME_PATH);
	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), `wasys-cmd-${arch}-`));
	try {
		const rootfsDir = path.join(tmpDir, "rootfs");
		await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
		const srcPath = path.join(tmpDir, `guest_cmd_${arch}.c`);
		const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
		await fsp.writeFile(
			srcPath,
			`#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#define AF_VSOCK_VAL 40
#define VMADDR_CID_HOST_VAL 2

struct sockaddr_vm_raw {
	uint16_t svm_family;
	uint16_t svm_reserved1;
	uint32_t svm_port;
	uint32_t svm_cid;
	uint8_t svm_zero[4];
};

static int send_frame(int fd, uint8_t type, const void *payload, uint16_t len) {
	uint8_t hdr[4];
	hdr[0] = type;
	hdr[1] = 0;
	hdr[2] = (uint8_t)(len & 0xff);
	hdr[3] = (uint8_t)((len >> 8) & 0xff);
	if (write(fd, hdr, 4) != 4) return -1;
	if (len > 0 && write(fd, payload, len) != len) return -1;
	return 0;
}

int main(void) {
	int fd = socket(AF_VSOCK_VAL, SOCK_STREAM, 0);
	if (fd < 0) return 1;
	struct sockaddr_vm_raw addr;
	memset(&addr, 0, sizeof(addr));
	addr.svm_family = AF_VSOCK_VAL;
	addr.svm_port = 1020;
	addr.svm_cid = VMADDR_CID_HOST_VAL;
	int rc = -1;
	for (int i = 0; i < 40; i++) {
		rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
		if (rc == 0) break;
		usleep(50000);
	}
	if (rc != 0) {
		printf("CMD_CONNECT_ERR=%d\\n", errno);
		fflush(stdout);
		close(fd);
		return 2;
	}
	if (send_frame(fd, 10, "hostecho", 8) != 0) return 3;
	if (send_frame(fd, 10, "from_guest", 10) != 0) return 4;
	uint8_t start[21];
	memset(start, 0, sizeof(start));
	start[0] = 1; /* version=1 */
	start[4] = 24; /* rows=24 */
	start[6] = 80; /* cols=80 */
	start[8] = 1; /* pid=1 */
	start[20] = '/';
	if (send_frame(fd, 1, start, sizeof(start)) != 0) return 5;

	uint8_t buf[512];
	size_t off = 0;
	int got_data = 0;
	int got_exit = 0;
	while (off < sizeof(buf) - 1) {
		ssize_t n = read(fd, buf + off, sizeof(buf) - 1 - off);
		if (n <= 0) break;
		off += (size_t)n;
		size_t pos = 0;
		while (pos + 4 <= off) {
			uint8_t ftype = buf[pos];
			uint16_t flen = (uint16_t)(buf[pos + 2] | (buf[pos + 3] << 8));
			if (pos + 4 + flen > off) break;
			if (ftype == 2 && flen > 0) {
				char msg[256] = {0};
				size_t cp = flen < sizeof(msg) - 1 ? flen : sizeof(msg) - 1;
				memcpy(msg, buf + pos + 4, cp);
				if (strstr(msg, "HOST_CMD_OK:from_guest")) got_data = 1;
			}
			if (ftype == 4 && flen >= 2 && buf[pos + 4] == 0 && buf[pos + 5] == 0) {
				got_exit = 1;
			}
			pos += 4 + flen;
		}
		if (got_data && got_exit) break;
	}
	close(fd);
	if (!got_data || !got_exit) {
		printf("CMD_BAD data=%d exit=%d off=%zu\\n", got_data, got_exit, off);
		fflush(stdout);
		return 6;
	}
	printf("HOST_CMD_E2E_PASS\\n");
	fflush(stdout);
	return 0;
}
`,
		);
		const cc = arch === "arm64" ? "aarch64-linux-gnu-gcc" : "gcc";
		const flags = arch === "arm64" ? ["-O2", "-static"] : ["-O2", "-static-pie"];
		execFileSync(cc, [...flags, srcPath, "-o", elfPath], { stdio: "pipe" });
		const cpioPath = path.join(tmpDir, "initramfs.cpio");
		execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		let output = "";
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			vsock: true,
			commands: {
				hostecho: (c) => `HOST_CMD_OK:${c.args.join(":")}\n`,
			},
			onOutput: (chunk) => {
				output += new TextDecoder().decode(chunk);
			},
		});
		try {
			const deadline = Date.now() + 20000;
			while (
				Date.now() < deadline &&
				!output.includes("HOST_CMD_E2E_PASS") &&
				!output.includes("::vm-test::") &&
				!output.includes("exitcode=")
			) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.match(output, /HOST_CMD_E2E_PASS/, `output=${output}`);
		} finally {
			await vm.stop().catch(() => {});
		}
	} finally {
		await fsp.rm(tmpDir, { recursive: true, force: true });
	}
}

test(
	"Real-kernel E2E: live arm64 guest invokes host CommandTable (opts.commands) over AF_VSOCK port 1020",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasAarch64Gcc },
	async () => runHostCommandE2E("arm64"),
);

test(
	"Real-kernel E2E: live x86_64 guest invokes host CommandTable (opts.commands) over AF_VSOCK port 1020",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) },
	async () => runHostCommandE2E("x86_64"),
);

test(
	"Real-kernel E2E: host execOn() executes kwtty RPC against listening x86_64 guest on AF_VSOCK port 1022 (TTY_PORT)",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) },
	async () => {
		const { execOn } = await import("../dist/node.js");
		const runtime = await import(RUNTIME_PATH);
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-tty-exec-"));
		try {
			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			const srcPath = path.join(tmpDir, "guest_tty_srv.c");
			const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
			await fsp.writeFile(
				srcPath,
				`#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#define AF_VSOCK_VAL 40
#define VMADDR_CID_ANY_VAL 0xffffffffU

struct sockaddr_vm_raw {
	uint16_t svm_family;
	uint16_t svm_reserved1;
	uint32_t svm_port;
	uint32_t svm_cid;
	uint8_t svm_zero[4];
};

static int send_frame(int fd, uint8_t type, const void *payload, uint16_t len) {
	uint8_t hdr[4];
	hdr[0] = type;
	hdr[1] = 0;
	hdr[2] = (uint8_t)(len & 0xff);
	hdr[3] = (uint8_t)((len >> 8) & 0xff);
	if (write(fd, hdr, 4) != 4) return -1;
	if (len > 0 && write(fd, payload, len) != len) return -1;
	return 0;
}

int main(void) {
	int lfd = socket(AF_VSOCK_VAL, SOCK_STREAM, 0);
	if (lfd < 0) return 1;
	struct sockaddr_vm_raw addr;
	memset(&addr, 0, sizeof(addr));
	addr.svm_family = AF_VSOCK_VAL;
	addr.svm_port = 1022;
	addr.svm_cid = VMADDR_CID_ANY_VAL;
	if (bind(lfd, (struct sockaddr *)&addr, sizeof(addr)) != 0) return 2;
	if (listen(lfd, 1) != 0) return 3;
	int cfd = accept(lfd, NULL, NULL);
	if (cfd < 0) return 4;
	uint8_t req[512];
	ssize_t n = read(cfd, req, sizeof(req));
	if (n < 4 || req[0] != 1) return 5;
	const char *out = "KWTTY_EXEC_OK";
	uint8_t opened[14] = {0};
	opened[0] = 1; /* version=1 */
	opened[6] = 1; /* pid=1 */
	if (send_frame(cfd, 1, opened, sizeof(opened)) != 0) return 6;
	if (send_frame(cfd, 2, out, (uint16_t)strlen(out)) != 0) return 6;
	uint8_t exit_payload[3] = {0, 0, 0};
	if (send_frame(cfd, 4, exit_payload, sizeof(exit_payload)) != 0) return 7;
	while (read(cfd, req, sizeof(req)) > 0) {}
	close(cfd);
	close(lfd);
	printf("TTY_EXECON_PASS\\n");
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
				vsock: true,
				onOutput: (chunk) => {
					output += new TextDecoder().decode(chunk);
				},
			});
			try {
				const deadline = Date.now() + 20000;
				let res;
				let lastErr;
				while (Date.now() < deadline && !output.includes("::vm-test::")) {
					try {
						res = await execOn(vm.vsock, "/bin/echo", ["TTY_RPC_OK"]);
						break;
					} catch (err) {
						lastErr = err;
						await new Promise((r) => setTimeout(r, 200));
					}
				}
				assert.ok(res, `expected execOn to succeed; lastErr=${String(lastErr)}; output=${output}`);
				assert.equal(res.exitCode, 0);
				assert.equal(res.stdout, "KWTTY_EXEC_OK");

				const doneDeadline = Date.now() + 10000;
				while (Date.now() < doneDeadline && !output.includes("TTY_EXECON_PASS")) {
					await new Promise((r) => setTimeout(r, 50));
				}
				assert.match(output, /TTY_EXECON_PASS/, `output=${output}`);
			} finally {
				await vm.stop().catch(() => {});
			}
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

test(
	"Real-kernel E2E: host spawnOn() runs interactive kwtty PTY (resize + write + stdout + exit) on AF_VSOCK port 1022",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) },
	async () => {
		const { spawnOn } = await import("../dist/node.js");
		const runtime = await import(RUNTIME_PATH);
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-tty-pty-"));
		try {
			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			const srcPath = path.join(tmpDir, "guest_pty_srv.c");
			const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
			await fsp.writeFile(
				srcPath,
				`#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#define AF_VSOCK_VAL 40
#define VMADDR_CID_ANY_VAL 0xffffffffU

struct sockaddr_vm_raw {
	uint16_t svm_family;
	uint16_t svm_reserved1;
	uint32_t svm_port;
	uint32_t svm_cid;
	uint8_t svm_zero[4];
};

static int send_frame(int fd, uint8_t type, const void *payload, uint16_t len) {
	uint8_t hdr[4];
	hdr[0] = type;
	hdr[1] = 0;
	hdr[2] = (uint8_t)(len & 0xff);
	hdr[3] = (uint8_t)((len >> 8) & 0xff);
	if (write(fd, hdr, 4) != 4) return -1;
	if (len > 0 && write(fd, payload, len) != len) return -1;
	return 0;
}

int main(void) {
	int lfd = socket(AF_VSOCK_VAL, SOCK_STREAM, 0);
	if (lfd < 0) return 1;
	struct sockaddr_vm_raw addr;
	memset(&addr, 0, sizeof(addr));
	addr.svm_family = AF_VSOCK_VAL;
	addr.svm_port = 1022;
	addr.svm_cid = VMADDR_CID_ANY_VAL;
	if (bind(lfd, (struct sockaddr *)&addr, sizeof(addr)) != 0) return 2;
	if (listen(lfd, 1) != 0) return 3;
	int cfd = accept(lfd, NULL, NULL);
	if (cfd < 0) return 4;

	uint8_t opened[14] = {0};
	opened[0] = 1;
	opened[6] = 1;
	if (send_frame(cfd, 1, opened, sizeof(opened)) != 0) return 5;

	uint8_t buf[1024];
	size_t off = 0;
	int got_resize = 0;
	int got_input = 0;
	while (off < sizeof(buf)) {
		ssize_t n = read(cfd, buf + off, sizeof(buf) - off);
		if (n <= 0) break;
		off += (size_t)n;
		size_t pos = 0;
		while (pos + 4 <= off) {
			uint8_t ftype = buf[pos];
			uint16_t flen = (uint16_t)(buf[pos + 2] | (buf[pos + 3] << 8));
			if (pos + 4 + flen > off) break;
			if (ftype == 3) got_resize = 1;
			if (ftype == 2 && flen > 0) {
				char msg[256] = {0};
				size_t cp = flen < sizeof(msg) - 1 ? flen : sizeof(msg) - 1;
				memcpy(msg, buf + pos + 4, cp);
				if (strstr(msg, "PING_PTY")) got_input = 1;
			}
			pos += 4 + flen;
		}
		if (pos > 0) {
			memmove(buf, buf + pos, off - pos);
			off -= pos;
		}
		if (got_resize && got_input) break;
	}
	if (!got_resize || !got_input) return 6;
	const char *out = "ECHO:PING_PTY";
	if (send_frame(cfd, 2, out, (uint16_t)strlen(out)) != 0) return 7;
	uint8_t exit_payload[3] = {0, 0, 0};
	if (send_frame(cfd, 4, exit_payload, sizeof(exit_payload)) != 0) return 8;
	while (read(cfd, buf, sizeof(buf)) > 0) {}
	close(cfd);
	close(lfd);
	printf("TTY_SPAWNON_PASS\\n");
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
				vsock: true,
				onOutput: (chunk) => {
					output += new TextDecoder().decode(chunk);
				},
			});
			try {
				const deadline = Date.now() + 20000;
				let pty;
				while (Date.now() < deadline && !output.includes("::vm-test::")) {
					try {
						pty = await spawnOn(vm.vsock, "/bin/sh");
						break;
					} catch {
						await new Promise((r) => setTimeout(r, 200));
					}
				}
				assert.ok(pty, `expected spawnOn to succeed; output=${output}`);
				let ptyOut = "";
				const reader = pty.output.getReader();
				const readAll = (async () => {
					while (true) {
						const { done, value } = await reader.read();
						if (done) break;
						ptyOut += new TextDecoder().decode(value);
					}
				})();
				pty.resize(120, 40);
				await pty.write("PING_PTY\n");
				const ended = await pty.ended;
				await readAll;
				assert.equal(ended.type, "exit");
				assert.equal(ended.code, 0);
				assert.equal(ptyOut, "ECHO:PING_PTY");

				const doneDeadline = Date.now() + 10000;
				while (Date.now() < doneDeadline && !output.includes("TTY_SPAWNON_PASS")) {
					await new Promise((r) => setTimeout(r, 50));
				}
				assert.match(output, /TTY_SPAWNON_PASS/, `output=${output}`);
			} finally {
				await vm.stop().catch(() => {});
			}
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

test(
	"Real-kernel E2E: host connectOn() relays kwtty connect stream on AF_VSOCK port 1022",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasHostGcc },
	async () => {
		const { connectOn } = await import("../dist/node.js");
		const runtime = await import(RUNTIME_PATH);
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-tty-connect-"));
		try {
			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			const srcPath = path.join(tmpDir, "guest_connect_srv.c");
			const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
			await fsp.writeFile(
				srcPath,
				`#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#define AF_VSOCK_VAL 40
#define VMADDR_CID_ANY_VAL 0xffffffffU

struct sockaddr_vm_raw {
	uint16_t svm_family;
	uint16_t svm_reserved1;
	uint32_t svm_port;
	uint32_t svm_cid;
	uint8_t svm_zero[4];
};

static int send_frame(int fd, uint8_t type, const void *payload, uint16_t len) {
	uint8_t hdr[4];
	hdr[0] = type;
	hdr[1] = 0;
	hdr[2] = (uint8_t)(len & 0xff);
	hdr[3] = (uint8_t)((len >> 8) & 0xff);
	if (write(fd, hdr, 4) != 4) return -1;
	if (len > 0 && write(fd, payload, len) != len) return -1;
	return 0;
}

int main(void) {
	int lfd = socket(AF_VSOCK_VAL, SOCK_STREAM, 0);
	if (lfd < 0) return 1;
	struct sockaddr_vm_raw addr;
	memset(&addr, 0, sizeof(addr));
	addr.svm_family = AF_VSOCK_VAL;
	addr.svm_port = 1022;
	addr.svm_cid = VMADDR_CID_ANY_VAL;
	if (bind(lfd, (struct sockaddr *)&addr, sizeof(addr)) != 0) return 2;
	if (listen(lfd, 1) != 0) return 3;
	int cfd = accept(lfd, NULL, NULL);
	if (cfd < 0) return 4;

	uint8_t opened[14] = {0};
	opened[0] = 1;
	opened[2] = 2; /* TTY_FEATURE_CONNECT */
	opened[6] = 1;
	if (send_frame(cfd, 1, opened, sizeof(opened)) != 0) return 5;

	/* First read TTY_OPEN frame from host before switching to raw connect stream */
	uint8_t hdr[4];
	if (read(cfd, hdr, 4) != 4) return 6;
	uint16_t open_len = (uint16_t)(hdr[2] | (hdr[3] << 8));
	uint8_t open_buf[512];
	size_t ooff = 0;
	while (ooff < open_len && ooff < sizeof(open_buf)) {
		ssize_t n = read(cfd, open_buf + ooff, open_len - ooff);
		if (n <= 0) break;
		ooff += (size_t)n;
	}

	char raw_buf[128] = {0};
	size_t rpos = 0;
	while (rpos < sizeof(raw_buf) - 1) {
		ssize_t n = read(cfd, raw_buf + rpos, sizeof(raw_buf) - 1 - rpos);
		if (n <= 0) break;
		rpos += (size_t)n;
		if (strstr(raw_buf, "CONNECT_PING")) break;
	}
	if (!strstr(raw_buf, "CONNECT_PING")) return 7;
	const char *out = "CONNECT_PONG";
	if (write(cfd, out, strlen(out)) != (ssize_t)strlen(out)) return 8;
	shutdown(cfd, SHUT_WR);
	while (read(cfd, raw_buf, sizeof(raw_buf)) > 0) {}
	close(cfd);
	close(lfd);
	printf("TTY_CONNECTON_PASS\\n");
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
				vsock: true,
				onOutput: (chunk) => {
					output += new TextDecoder().decode(chunk);
				},
			});
			try {
				const deadline = Date.now() + 20000;
				let sock;
				while (Date.now() < deadline && !output.includes("::vm-test::")) {
					try {
						sock = await connectOn(vm.vsock, 7777);
						break;
					} catch {
						await new Promise((r) => setTimeout(r, 200));
					}
				}
				assert.ok(sock, `expected connectOn to succeed; output=${output}`);
				let sockOut = "";
				const reader = sock.readable.getReader();
				const readAll = (async () => {
					while (true) {
						const { done, value } = await reader.read();
						if (done) break;
						sockOut += new TextDecoder().decode(value);
					}
				})();
				const writer = sock.writable.getWriter();
				await writer.write(new TextEncoder().encode("CONNECT_PING"));
				await readAll;
				assert.equal(sockOut, "CONNECT_PONG");
				await writer.close();

				const doneDeadline = Date.now() + 10000;
				while (Date.now() < doneDeadline && !output.includes("TTY_CONNECTON_PASS")) {
					await new Promise((r) => setTimeout(r, 50));
				}
				assert.match(output, /TTY_CONNECTON_PASS/, `output=${output}`);
			} finally {
				await vm.stop().catch(() => {});
			}
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

async function runNetTunnelE2E(arch) {
	const runtime = await import(RUNTIME_PATH);
	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), `wasys-tunnel-${arch}-`));
	try {
		const rootfsDir = path.join(tmpDir, "rootfs");
		await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
		const srcPath = path.join(tmpDir, `guest_tunnel_${arch}.c`);
		const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
		await fsp.writeFile(
			srcPath,
			`#include <arpa/inet.h>
#include <errno.h>
#include <linux/netlink.h>
#include <linux/rtnetlink.h>
#include <net/if.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

static int add_default_gw(const char *gw_ip) {
	int nl = socket(AF_NETLINK, SOCK_RAW, NETLINK_ROUTE);
	if (nl < 0) return -errno;
	struct {
		struct nlmsghdr nlh;
		struct rtmsg rtm;
		char buf[64];
	} req;
	memset(&req, 0, sizeof(req));
	req.nlh.nlmsg_len = NLMSG_LENGTH(sizeof(struct rtmsg));
	req.nlh.nlmsg_type = RTM_NEWROUTE;
	req.nlh.nlmsg_flags = NLM_F_REQUEST | NLM_F_CREATE | NLM_F_REPLACE | NLM_F_ACK;
	req.nlh.nlmsg_seq = 1;
	req.rtm.rtm_family = AF_INET;
	req.rtm.rtm_table = RT_TABLE_MAIN;
	req.rtm.rtm_protocol = RTPROT_BOOT;
	req.rtm.rtm_scope = RT_SCOPE_UNIVERSE;
	req.rtm.rtm_type = RTN_UNICAST;

	struct rtattr *rta = (struct rtattr *)((char *)&req + NLMSG_ALIGN(req.nlh.nlmsg_len));
	rta->rta_type = RTA_GATEWAY;
	rta->rta_len = RTA_LENGTH(4);
	struct in_addr gw_addr;
	inet_pton(AF_INET, gw_ip, &gw_addr);
	memcpy(RTA_DATA(rta), &gw_addr, 4);
	req.nlh.nlmsg_len = NLMSG_ALIGN(req.nlh.nlmsg_len) + RTA_ALIGN(rta->rta_len);

	struct sockaddr_nl sa;
	memset(&sa, 0, sizeof(sa));
	sa.nl_family = AF_NETLINK;
	if (sendto(nl, &req, req.nlh.nlmsg_len, 0, (struct sockaddr *)&sa, sizeof(sa)) < 0) {
		int e = errno;
		close(nl);
		return -e;
	}
	char resp[256];
	ssize_t n = recv(nl, resp, sizeof(resp), 0);
	close(nl);
	if (n >= (ssize_t)sizeof(struct nlmsghdr)) {
		struct nlmsghdr *rh = (struct nlmsghdr *)resp;
		if (rh->nlmsg_type == NLMSG_ERROR) {
			struct nlmsgerr *err = (struct nlmsgerr *)NLMSG_DATA(rh);
			if (err->error != 0) return err->error;
		}
	}
	return 0;
}

static int set_if_addr(int fd, const char *ifname, unsigned long req, const char *ip) {
	struct ifreq ifr;
	memset(&ifr, 0, sizeof(ifr));
	strncpy(ifr.ifr_name, ifname, IFNAMSIZ - 1);
	struct sockaddr_in *sin = (struct sockaddr_in *)&ifr.ifr_addr;
	sin->sin_family = AF_INET;
	inet_pton(AF_INET, ip, &sin->sin_addr);
	return ioctl(fd, req, &ifr);
}

int main(void) {
	int s = socket(AF_INET, SOCK_DGRAM, 0);
	if (s < 0) return 1;
	struct ifreq ifr;
	memset(&ifr, 0, sizeof(ifr));
	strncpy(ifr.ifr_name, "eth0", IFNAMSIZ - 1);
	if (ioctl(s, SIOCGIFFLAGS, &ifr) != 0) return 2;
	ifr.ifr_flags |= IFF_UP | IFF_RUNNING;
	if (ioctl(s, SIOCSIFFLAGS, &ifr) != 0) return 3;
	if (set_if_addr(s, "eth0", SIOCSIFADDR, "10.0.2.15") != 0) return 4;
	if (set_if_addr(s, "eth0", SIOCSIFNETMASK, "255.255.255.0") != 0) return 5;

	int rrc = add_default_gw("10.0.2.2");
	if (rrc != 0) {
		printf("TUN_ROUTE_ERR=%d\\n", -rrc);
		fflush(stdout);
		return 7;
	}

	struct sockaddr_in dst;
	memset(&dst, 0, sizeof(dst));
	dst.sin_family = AF_INET;
	dst.sin_port = htons(9000);
	inet_pton(AF_INET, "100.64.0.2", &dst.sin_addr);

	struct timeval tv = { 0, 200000 };
	setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));

	char rbuf[64] = {0};
	ssize_t rn = -1;
	for (int i = 0; i < 15; i++) {
		const char *msg = "TUN_PING";
		sendto(s, msg, strlen(msg), 0, (struct sockaddr *)&dst, sizeof(dst));
		rn = recvfrom(s, rbuf, sizeof(rbuf) - 1, 0, NULL, NULL);
		if (rn > 0) break;
	}
	close(s);
	if (rn <= 0 || strcmp(rbuf, "TUN_PONG") != 0) {
		printf("TUN_FAIL rn=%zd buf=%s\\n", rn, rbuf);
		fflush(stdout);
		return 6;
	}
	printf("TUNNEL_E2E_PASS\\n");
	fflush(stdout);
	return 0;
}
`,
		);
		const cc = arch === "arm64" ? "aarch64-linux-gnu-gcc" : "gcc";
		const flags = arch === "arm64" ? ["-O2", "-static"] : ["-O2", "-static-pie"];
		execFileSync(cc, [...flags, srcPath, "-o", elfPath], { stdio: "pipe" });
		const cpioPath = path.join(tmpDir, "initramfs.cpio");
		execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const ipChecksum = (buf) => {
			let sum = 0;
			for (let i = 0; i < buf.length; i += 2) {
				sum += (buf[i] << 8) | (buf[i + 1] ?? 0);
			}
			while (sum >>> 16) sum = (sum & 0xffff) + (sum >>> 16);
			return (~sum) & 0xffff;
		};

		let tunneledCount = 0;
		const tunnel = {
			ipv4: 0x64400001,
			routesIPv4: (dstIp) => dstIp === 0x64400002,
			onPacket: null,
			sendPacket(ipPkt) {
				if (ipPkt.byteLength < 28 || ipPkt[9] !== 17) return false;
				const ihl = (ipPkt[0] & 0x0f) * 4;
				const srcPort = (ipPkt[ihl] << 8) | ipPkt[ihl + 1];
				const dstPort = (ipPkt[ihl + 2] << 8) | ipPkt[ihl + 3];
				if (dstPort !== 9000) return false;
				tunneledCount++;
				const payload = new TextEncoder().encode("TUN_PONG");
				const udpLen = 8 + payload.byteLength;
				const totalLen = 20 + udpLen;
				const reply = new Uint8Array(totalLen);
				reply[0] = 0x45;
				reply[2] = (totalLen >> 8) & 0xff;
				reply[3] = totalLen & 0xff;
				reply[8] = 64;
				reply[9] = 17;
				reply.set(ipPkt.subarray(16, 20), 12); // src = 100.64.0.2
				reply.set(ipPkt.subarray(12, 16), 16); // dst = guest IP
				const csum = ipChecksum(reply.subarray(0, 20));
				reply[10] = (csum >> 8) & 0xff;
				reply[11] = csum & 0xff;
				reply[20] = (dstPort >> 8) & 0xff;
				reply[21] = dstPort & 0xff;
				reply[22] = (srcPort >> 8) & 0xff;
				reply[23] = srcPort & 0xff;
				reply[24] = (udpLen >> 8) & 0xff;
				reply[25] = udpLen & 0xff;
				reply.set(payload, 28);
				tunnel.onPacket?.(reply);
				return true;
			},
		};

		let output = "";
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			net: { kind: "net", backend: { kind: "direct" }, tunnel },
			onOutput: (chunk) => {
				output += new TextDecoder().decode(chunk);
			},
		});
		try {
			const deadline = Date.now() + 20000;
			while (
				Date.now() < deadline &&
				!output.includes("TUNNEL_E2E_PASS") &&
				!output.includes("::vm-test::") &&
				!output.includes("exitcode=")
			) {
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.match(output, /TUNNEL_E2E_PASS/, `output=${output}`);
			assert.ok(tunneledCount > 0);
		} finally {
			await vm.stop().catch(() => {});
		}
	} finally {
		await fsp.rm(tmpDir, { recursive: true, force: true });
	}
}

test(
	"Real-kernel E2E: live x86_64 guest round-trips L3 IPv4 UDP through NetTunnel (100.64.0.2)",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasHostGcc },
	async () => runNetTunnelE2E("x86_64"),
);

test(
	"Real-kernel E2E: live arm64 guest round-trips L3 IPv4 UDP through NetTunnel (100.64.0.2)",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasAarch64Gcc },
	async () => runNetTunnelE2E("arm64"),
);

test(
	"Real-kernel E2E: @wasys-dev/unkernel compat entrypoint forwards initrd, mounts, zram, net, vsock on vmlinux.wasm",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasHostGcc },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-unkernel-full-compat-"));
		try {
			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			const srcPath = path.join(tmpDir, "guest_compat.c");
			const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
			await fsp.writeFile(
				srcPath,
				`#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <unistd.h>

int main(void) {
	int cfd = open("/proc/cmdline", O_RDONLY);
	char cmdline[512] = {0};
	if (cfd >= 0) {
		read(cfd, cmdline, sizeof(cmdline) - 1);
		close(cfd);
	}
	mkdir("/mnt", 0755);
	mkdir("/mnt/host", 0755);
	if (mount("mnt_host", "/mnt/host", "virtiofs", 0, NULL) != 0) {
		printf("COMPAT_MOUNT_FAIL\\n");
		fflush(stdout);
		return 1;
	}
	int mfd = open("/mnt/host/compat.txt", O_RDONLY);
	char mbuf[64] = {0};
	if (mfd >= 0) {
		read(mfd, mbuf, sizeof(mbuf) - 1);
		close(mfd);
	}
	if (!strstr(cmdline, "kw.zram=50%") || strcmp(mbuf, "FROM_UNKERNEL_COMPAT") != 0) {
		printf("COMPAT_BAD cmdline=%s mbuf=%s\\n", cmdline, mbuf);
		fflush(stdout);
		return 2;
	}
	printf("UNKERNEL_COMPAT_E2E_PASS\\n");
	fflush(stdout);
	return 0;
}
`,
			);
			execFileSync("gcc", ["-O2", "-static-pie", srcPath, "-o", elfPath], { stdio: "pipe" });
			const cpioPath = path.join(tmpDir, "initramfs.cpio");
			execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);
			const initrd = new Uint8Array(await fsp.readFile(cpioPath));

			const mem = new MemFs({ "/compat.txt": new TextEncoder().encode("FROM_UNKERNEL_COMPAT") });
			let output = "";
			const vm = await createUnkernel({
				runtime,
				cpus: 1,
				initrd,
				zram: true,
				vsock: true,
				net: { kind: "net", backend: { kind: "direct" } },
				mounts: { "/mnt/host": mem },
				onOutput: (chunk) => {
					output += new TextDecoder().decode(chunk);
				},
			});
			try {
				const deadline = Date.now() + 20000;
				while (
					Date.now() < deadline &&
					!output.includes("UNKERNEL_COMPAT_E2E_PASS") &&
					!output.includes("::vm-test::") &&
					!output.includes("exitcode=")
				) {
					await new Promise((r) => setTimeout(r, 50));
				}
				assert.match(output, /UNKERNEL_COMPAT_E2E_PASS/, `output=${output}`);
			} finally {
				await vm.stop().catch(() => {});
			}
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

test(
	"Real-kernel E2E: zswap cmdline and display framebuffer (/dev/fb0) probe on vmlinux.wasm",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasHostGcc },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-fb0-zswap-"));
		try {
			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			const srcPath = path.join(tmpDir, "guest_fb0.c");
			const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
			await fsp.writeFile(
				srcPath,
				`#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

#define FBIOGET_VSCREENINFO_VAL 0x4600

int main(void) {
	int cfd = open("/proc/cmdline", O_RDONLY);
	char cmdline[512] = {0};
	if (cfd >= 0) {
		read(cfd, cmdline, sizeof(cmdline) - 1);
		close(cfd);
	}
	int fbd = open("/dev/fb0", O_RDWR);
	int fb_ok = (fbd >= 0);
	if (fbd >= 0) close(fbd);
	if (!strstr(cmdline, "zswap.enabled=1") || !fb_ok) {
		printf("FB0_BAD cmdline=%s fbd=%d\\n", cmdline, fbd);
		fflush(stdout);
		return 1;
	}
	printf("FB0_ZSWAP_PASS fbd=%d\\n", fbd);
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
				zswap: true,
				display: true,
				onOutput: (chunk) => {
					output += new TextDecoder().decode(chunk);
				},
			});
			try {
				const deadline = Date.now() + 20000;
				while (
					Date.now() < deadline &&
					!/FB0_ZSWAP_PASS fbd=\d+/.test(output) &&
					!output.includes("::vm-test::") &&
					!output.includes("exitcode=")
				) {
					await new Promise((r) => setTimeout(r, 50));
				}
				assert.match(output, /FB0_ZSWAP_PASS fbd=\d+/, `output=${output}`);
			} finally {
				await vm.stop().catch(() => {});
			}
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

test(
	"Real-kernel E2E: aslr:true cmdline and readOnly:true virtiofs mount rejects guest writes on vmlinux.wasm",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasHostGcc },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-ro-aslr-"));
		try {
			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			const srcPath = path.join(tmpDir, "guest_ro_aslr.c");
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
	int cfd = open("/proc/cmdline", O_RDONLY);
	char cmdline[512] = {0};
	if (cfd >= 0) {
		read(cfd, cmdline, sizeof(cmdline) - 1);
		close(cfd);
	}
	mkdir("/mnt", 0755);
	mkdir("/mnt/ro", 0755);
	if (mount("mnt_ro", "/mnt/ro", "virtiofs", 0, NULL) != 0) return 1;
	int rfd = open("/mnt/ro/ro.txt", O_RDONLY);
	char buf[32] = {0};
	if (rfd >= 0) {
		read(rfd, buf, sizeof(buf) - 1);
		close(rfd);
	}
	int wfd = open("/mnt/ro/blocked.txt", O_WRONLY | O_CREAT, 0644);
	int werr = (wfd < 0) ? errno : 0;
	if (wfd >= 0) close(wfd);
	if (!strstr(cmdline, "kw.aslr=1") || strcmp(buf, "READONLY_OK") != 0 || wfd >= 0) {
		printf("RO_ASLR_BAD cmdline=%s buf=%s wfd=%d werr=%d\\n", cmdline, buf, wfd, werr);
		fflush(stdout);
		return 2;
	}
	printf("RO_ASLR_PASS werr=%d\\n", werr);
	fflush(stdout);
	return 0;
}
`,
			);
			execFileSync("gcc", ["-O2", "-static-pie", srcPath, "-o", elfPath], { stdio: "pipe" });
			const cpioPath = path.join(tmpDir, "initramfs.cpio");
			execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

			const roFs = new MemFs({ "/ro.txt": new TextEncoder().encode("READONLY_OK") });
			let output = "";
			const vm = await createKernel({
				runtime,
				cpus: 1,
				initcpio,
				aslr: true,
				mounts: { "/mnt/ro": { fs: roFs, readOnly: true } },
				onOutput: (chunk) => {
					output += new TextDecoder().decode(chunk);
				},
			});
			try {
				const deadline = Date.now() + 20000;
				while (
					Date.now() < deadline &&
					!output.includes("RO_ASLR_PASS") &&
					!output.includes("::vm-test::") &&
					!output.includes("exitcode=")
				) {
					await new Promise((r) => setTimeout(r, 50));
				}
				assert.match(output, /RO_ASLR_PASS werr=\d+/, `output=${output}`);
			} finally {
				await vm.stop().catch(() => {});
			}
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

test(
	"Real-kernel E2E: WorkerKernel forwards MemFs virtio-fs mount and NetStack to vmlinux.wasm",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasHostGcc },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-worker-vfs-"));
		try {
			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			const srcPath = path.join(tmpDir, "guest_worker_vfs.c");
			const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
			await fsp.writeFile(
				srcPath,
				`#include <fcntl.h>
#include <net/if.h>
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
	if (mount("mnt_host", "/mnt/host", "virtiofs", 0, NULL) != 0) return 1;
	int fd = open("/mnt/host/worker.txt", O_RDONLY);
	char buf[64] = {0};
	if (fd >= 0) {
		read(fd, buf, sizeof(buf) - 1);
		close(fd);
	}
	int s = socket(AF_INET, SOCK_DGRAM, 0);
	struct ifreq ifr;
	memset(&ifr, 0, sizeof(ifr));
	strncpy(ifr.ifr_name, "eth0", IFNAMSIZ - 1);
	int has_eth0 = (s >= 0 && ioctl(s, SIOCGIFFLAGS, &ifr) == 0);
	if (s >= 0) close(s);
	if (strcmp(buf, "WORKER_VFS_OK") != 0 || !has_eth0) {
		printf("WORKER_VFS_BAD buf=%s eth0=%d\\n", buf, has_eth0);
		fflush(stdout);
		return 2;
	}
	printf("WORKER_VFS_NET_PASS\\n");
	fflush(stdout);
	return 0;
}
`,
			);
			execFileSync("gcc", ["-O2", "-static-pie", srcPath, "-o", elfPath], { stdio: "pipe" });
			const cpioPath = path.join(tmpDir, "initramfs.cpio");
			execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

			const mem = new MemFs({ "/worker.txt": new TextEncoder().encode("WORKER_VFS_OK") });
			const worker = new WorkerKernel(
				createInProcessWorkerTransport(
					(bootSpec) =>
						createKernel({
							...bootSpec,
							runtime,
							mounts: { "/mnt/host": mem },
							net: { kind: "net", backend: { kind: "direct" } },
						}),
					{ mountsHandledAtBoot: true },
				),
				{
					initcpio,
					mounts: { "/mnt/host": mem },
					net: { kind: "net", backend: { kind: "direct" } },
				},
			);
			let output = "";
			const unsub = worker.onOutput((chunk) => {
				output += new TextDecoder().decode(chunk);
			});
			try {
				await worker.boot();
				const deadline = Date.now() + 20000;
				while (
					Date.now() < deadline &&
					!output.includes("WORKER_VFS_NET_PASS") &&
					!output.includes("::vm-test::") &&
					!output.includes("exitcode=")
				) {
					await new Promise((r) => setTimeout(r, 50));
				}
				assert.match(output, /WORKER_VFS_NET_PASS/, `output=${output}`);
			} finally {
				unsub();
				await worker.stop().catch(() => {});
			}
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

test(
	"Real-kernel E2E: CLI --mount <dir>:/mnt/host --net-mtu 1400 boots vmlinux.wasm and reads host file",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasHostGcc },
	async () => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-cli-mount-smp-"));
		try {
			const hostShare = path.join(tmpDir, "share");
			await fsp.mkdir(hostShare, { recursive: true });
			await fsp.writeFile(path.join(hostShare, "cli.txt"), "CLI_HOST_SHARE_OK");

			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			const srcPath = path.join(tmpDir, "guest_cli_mount.c");
			const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
			await fsp.writeFile(
				srcPath,
				`#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <unistd.h>

int main(void) {
	mkdir("/mnt", 0755);
	mkdir("/mnt/host", 0755);
	if (mount("mnt_host", "/mnt/host", "virtiofs", 0, NULL) != 0) return 1;
	int fd = open("/mnt/host/cli.txt", O_RDONLY);
	char buf[64] = {0};
	if (fd >= 0) {
		read(fd, buf, sizeof(buf) - 1);
		close(fd);
	}
	if (strcmp(buf, "CLI_HOST_SHARE_OK") != 0) {
		printf("CLI_MOUNT_BAD=%s\\n", buf);
		fflush(stdout);
		return 2;
	}
	printf("CLI_MOUNT_SMP_PASS\\n");
	fflush(stdout);
	return 0;
}
`,
			);
			execFileSync("gcc", ["-O2", "-static-pie", srcPath, "-o", elfPath], { stdio: "pipe" });
			const cpioPath = path.join(tmpDir, "initramfs.cpio");
			execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);

			const cliPath = path.resolve("dist/cli.js");
			const child = spawn(
				process.execPath,
				[
					cliPath,
					"--runtime",
					RUNTIME_PATH,
					"--initrd",
					cpioPath,
					"--mount",
					`${hostShare}:/mnt/host`,
					"--net-mtu",
					"1400",
				],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			let output = "";
			child.stdout.on("data", (d) => {
				output += d.toString();
			});
			child.stderr.on("data", (d) => {
				output += d.toString();
			});
			try {
				const deadline = Date.now() + 20000;
				while (
					Date.now() < deadline &&
					!output.includes("CLI_MOUNT_SMP_PASS") &&
					!output.includes("::vm-test::") &&
					!output.includes("exitcode=")
				) {
					await new Promise((r) => setTimeout(r, 50));
				}
				assert.match(output, /virtiofs virtio\d+: discovered new tag: mnt_host/, `output=${output}`);
				assert.match(output, /CLI_MOUNT_SMP_PASS/, `output=${output}`);
			} finally {
				child.kill("SIGTERM");
				await new Promise((resolve) => child.once("exit", resolve));
			}
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);

test(
	"Real-kernel E2E: wasys/unkernel subpath mounts MemFs and exposes vm.jit telemetry on vmlinux.wasm",
	{ skip: !hasRuntime || !fs.existsSync(ARM64_ROOTFS_DIR) || !hasHostGcc },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-subpath-jit-"));
		try {
			const rootfsDir = path.join(tmpDir, "rootfs");
			await fsp.cp(ARM64_ROOTFS_DIR, rootfsDir, { recursive: true });
			const srcPath = path.join(tmpDir, "guest_subpath.c");
			const elfPath = path.join(rootfsDir, "x86-write-exit.elf");
			await fsp.writeFile(
				srcPath,
				`#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <unistd.h>

int main(void) {
	mkdir("/mnt", 0755);
	mkdir("/mnt/host", 0755);
	if (mount("mnt_host", "/mnt/host", "virtiofs", 0, NULL) != 0) return 1;
	int fd = open("/mnt/host/subpath.txt", O_RDONLY);
	char buf[64] = {0};
	if (fd >= 0) {
		read(fd, buf, sizeof(buf) - 1);
		close(fd);
	}
	if (strcmp(buf, "WASYS_SUBPATH_OK") != 0) return 2;
	printf("SUBPATH_JIT_PASS\\n");
	fflush(stdout);
	return 0;
}
`,
			);
			execFileSync("gcc", ["-O2", "-static-pie", srcPath, "-o", elfPath], { stdio: "pipe" });
			const cpioPath = path.join(tmpDir, "initramfs.cpio");
			execFileSync("sh", ["-c", `cd "${rootfsDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${cpioPath}"`]);
			const initrd = new Uint8Array(await fsp.readFile(cpioPath));

			const mem = new MemFs({ "/subpath.txt": new TextEncoder().encode("WASYS_SUBPATH_OK") });
			let output = "";
			const vm = await createWasysUnkernel({
				runtime,
				cpus: 1,
				initrd,
				mounts: { "/mnt/host": mem },
				onOutput: (chunk) => {
					output += new TextDecoder().decode(chunk);
				},
			});
			try {
				const deadline = Date.now() + 20000;
				while (
					Date.now() < deadline &&
					!output.includes("SUBPATH_JIT_PASS") &&
					!output.includes("::vm-test::") &&
					!output.includes("exitcode=")
				) {
					await new Promise((r) => setTimeout(r, 50));
				}
				assert.match(output, /SUBPATH_JIT_PASS/, `output=${output}`);
				assert.equal(typeof vm.jit.caps(), "number");
				assert.equal(typeof vm.jit.capabilities().simd, "boolean");
				assert.equal(typeof vm.jit.stats().compiled, "number");
			} finally {
				await vm.stop().catch(() => {});
			}
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	},
);
