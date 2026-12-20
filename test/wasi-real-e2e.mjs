import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import { createKernel } from "../dist/node.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const INITRAMFS_DIR = process.env.WASYS_BASE_CPIO_DIR ?? "/tmp/wasys-base-initramfs";
const WASM64_SDK_STORE = process.env.WASM64_SDK_STORE ?? "/tmp/sdk-736384f-store/store";
const WASM64_CC =
	"/nix/store/hgww85jfbbda75jq57pmjhs7f15rl415-linux-wasm-dynamic-sdk-wasm64/bin/wasm-linux-dlopen-cc";

function leb(n) {
	const out = [];
	do {
		let b = n & 0x7f;
		n >>>= 7;
		if (n) b |= 0x80;
		out.push(b);
	} while (n);
	return out;
}

function sleb(n) {
	const out = [];
	let more = true;
	while (more) {
		let b = n & 0x7f;
		n >>= 7;
		if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) {
			more = false;
		} else {
			b |= 0x80;
		}
		out.push(b);
	}
	return out;
}

function sec(id, bytes) {
	return [id, ...leb(bytes.length), ...bytes];
}

function str(s) {
	const b = [...new TextEncoder().encode(s)];
	return [...leb(b.length), ...b];
}

function buildHelloWasiModule(message = "hello-wasi\n", exitCode = 42) {
	const typeSec = sec(1, [
		3,
		0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, // fd_write
		0x60, 1, 0x7f, 0,                         // proc_exit
		0x60, 0, 0,                               // _start
	]);
	const importSec = sec(2, [
		2,
		...str("wasi_snapshot_preview1"), ...str("fd_write"), 0x00, 0,
		...str("wasi_snapshot_preview1"), ...str("proc_exit"), 0x00, 1,
	]);
	const funcSec = sec(3, [1, 2]);
	const memSec = sec(5, [1, 0x00, 1]);
	const exportSec = sec(7, [
		2,
		...str("memory"), 0x02, 0,
		...str("_start"), 0x00, 2,
	]);
	const body = [
		0,
		0x41, 1, 0x41, 0, 0x41, 1, 0x41, 8,
		0x10, 0, 0x1a,
		0x41, ...leb(exitCode), 0x10, 1,
		0x0b,
	];
	const codeSec = sec(10, [1, ...leb(body.length), ...body]);
	const msg = [...new TextEncoder().encode(message)];
	const dataBytes = [16, 0, 0, 0, msg.length, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...msg];
	const dataSec = sec(11, [1, 0, 0x41, 0, 0x0b, ...leb(dataBytes.length), ...dataBytes]);
	const wasm = new Uint8Array([
		0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
		...typeSec,
		...importSec,
		...funcSec,
		...memSec,
		...exportSec,
		...codeSec,
		...dataSec,
	]);
	assert.ok(WebAssembly.validate(wasm), "generated WASI preview1 module must validate");
	return wasm;
}

/**
 * Generates a valid wasm32-wasi preview1 binary that performs a real guest
 * filesystem round-trip via preopen fd 3:
 *   path_open(3, 0, "tmp/wasi-fs.txt", ...) -> fd_write -> fd_seek(0) ->
 *   fd_read -> fd_close -> fd_write(1, read_buf) -> proc_exit(0).
 */
function buildFsRoundTripWasiModule(relPath = "tmp/wasi-fs.txt", payload = "fs-ok\n") {
	const typeSec = sec(1, [
		// 0: path_open(i32,i32,i32,i32,i32,i64,i64,i32,i32)->i32
		// 1: fd_write/fd_read(i32,i32,i32,i32)->i32
		// 2: fd_seek(i32,i64,i32,i32)->i32
		// 3: fd_close(i32)->i32
		// 4: proc_exit(i32)->()
		// 5: _start()->()
		6,
		0x60, 9, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7e, 0x7e, 0x7f, 0x7f, 1, 0x7f,
		0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f,
		0x60, 4, 0x7f, 0x7e, 0x7f, 0x7f, 1, 0x7f,
		0x60, 1, 0x7f, 1, 0x7f,
		0x60, 1, 0x7f, 0,
		0x60, 0, 0,
	]);
	const importSec = sec(2, [
		6,
		...str("wasi_snapshot_preview1"), ...str("path_open"), 0x00, 0,
		...str("wasi_snapshot_preview1"), ...str("fd_write"), 0x00, 1,
		...str("wasi_snapshot_preview1"), ...str("fd_read"), 0x00, 1,
		...str("wasi_snapshot_preview1"), ...str("fd_seek"), 0x00, 2,
		...str("wasi_snapshot_preview1"), ...str("fd_close"), 0x00, 3,
		...str("wasi_snapshot_preview1"), ...str("proc_exit"), 0x00, 4,
	]);
	const funcSec = sec(3, [1, 5]);
	const memSec = sec(5, [1, 0x00, 1]);
	const exportSec = sec(7, [
		2,
		...str("memory"), 0x02, 0,
		...str("_start"), 0x00, 6,
	]);
	// Memory layout:
	//   0..3:   opened fd (out)
	//   8..15:  iovec for write (ptr=64, len=payload.length)
	//   16..23: iovec for read  (ptr=128, len=payload.length)
	//   24..27: nwritten/nread
	//   32..39: seek result (u64)
	//   64..:   write payload bytes
	//   128..:  read buffer
	//   192..:  relPath bytes
	const pBytes = [...new TextEncoder().encode(payload)];
	const rBytes = [...new TextEncoder().encode(relPath)];
	const body = [
		1, 1, 0x7f, // local 0: i32 fd
		// path_open(3, 0, 192, rBytes.length, O_CREAT|O_TRUNC=9, base=70, inheriting=0, fdflags=0, out=0)
		0x41, 3,
		0x41, 0,
		0x41, ...sleb(192),
		0x41, ...sleb(rBytes.length),
		0x41, 9,
		0x42, ...sleb(70),
		0x42, 0,
		0x41, 0,
		0x41, 0,
		0x10, 0, // call path_open
		0x04, 0x40, 0x41, 10, 0x10, 5, 0x0b, // if err != 0 proc_exit(10)
		0x41, 0, 0x28, 2, 0, 0x21, 0, // local.set 0 = i32.load[0]
		// fd_write(fd, 8, 1, 24)
		0x20, 0, 0x41, 8, 0x41, 1, 0x41, 24,
		0x10, 1,
		0x04, 0x40, 0x41, 11, 0x10, 5, 0x0b, // if err != 0 proc_exit(11)
		// fd_seek(fd, 0, 0=SET, 32)
		0x20, 0, 0x42, 0, 0x41, 0, 0x41, 32,
		0x10, 3,
		0x04, 0x40, 0x41, 12, 0x10, 5, 0x0b, // if err != 0 proc_exit(12)
		// fd_read(fd, 16, 1, 24)
		0x20, 0, 0x41, 16, 0x41, 1, 0x41, 24,
		0x10, 2,
		0x04, 0x40, 0x41, 13, 0x10, 5, 0x0b, // if err != 0 proc_exit(13)
		// fd_close(fd)
		0x20, 0,
		0x10, 4,
		0x04, 0x40, 0x41, 14, 0x10, 5, 0x0b, // if err != 0 proc_exit(14)
		// fd_write(1, 16, 1, 24) -> echo read buffer to stdout
		0x41, 1, 0x41, 16, 0x41, 1, 0x41, 24,
		0x10, 1,
		0x1a,
		// proc_exit(0)
		0x41, 0, 0x10, 5,
		0x0b,
	];
	const codeSec = sec(10, [1, ...leb(body.length), ...body]);
	const dataSec = sec(11, [
		4,
		0, 0x41, 8, 0x0b, 8, 64, 0, 0, 0, pBytes.length, 0, 0, 0,
		0, 0x41, 16, 0x0b, 8, 128, 0, 0, 0, pBytes.length, 0, 0, 0,
		0, 0x41, ...sleb(64), 0x0b, ...leb(pBytes.length), ...pBytes,
		0, 0x41, ...sleb(192), 0x0b, ...leb(rBytes.length), ...rBytes,
	]);
	const wasm = new Uint8Array([
		0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
		...typeSec,
		...importSec,
		...funcSec,
		...memSec,
		...exportSec,
		...codeSec,
		...dataSec,
	]);
	assert.ok(WebAssembly.validate(wasm), "generated WASI fs round-trip module must validate");
	return wasm;
}

function compileWasm64Helper(srcPath, outPath) {
	execFileSync(
		"bwrap",
		[
			"--tmpfs", "/",
			"--ro-bind", "/usr", "/usr",
			"--ro-bind", "/lib", "/lib",
			"--ro-bind", "/lib64", "/lib64",
			"--ro-bind", "/bin", "/bin",
			"--ro-bind", "/etc", "/etc",
			"--dev", "/dev",
			"--proc", "/proc",
			"--bind", "/tmp", "/tmp",
			"--ro-bind", WASM64_SDK_STORE, "/nix/store",
			WASM64_CC,
			"-O2",
			"-fuse-ld=lld",
			srcPath,
			"-o",
			outPath,
		],
		{ stdio: "pipe" },
	);
	fs.chmodSync(outPath, 0o755);
}

const HAS_SDK = fs.existsSync(
	path.join(WASM64_SDK_STORE, "hgww85jfbbda75jq57pmjhs7f15rl415-linux-wasm-dynamic-sdk-wasm64"),
);

for (const arch of ["x86_64", "arm64"]) {
	const cpioPath = path.join(INITRAMFS_DIR, `wasys-base-${arch}.cpio`);
	const canRun = fs.existsSync(RUNTIME_PATH) && fs.existsSync(cpioPath) && HAS_SDK;

	test(
		`Real-kernel WASI preview1 E2E (${arch}): binfmt_misc -> /usr/bin/wasys-wasi -> AF_VSOCK:1021 returns exitCode 42`,
		{ skip: !canRun },
		async () => {
			const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), `wasys-wasi-e2e-${arch}-`));
			try {
				const rootDir = path.join(tmpDir, "root");
				await fsp.mkdir(rootDir, { recursive: true });
				const rawCpio = await fsp.readFile(cpioPath);
				const cpioBytes = rawCpio[0] === 0x1f && rawCpio[1] === 0x8b ? zlib.gunzipSync(rawCpio) : rawCpio;
				execFileSync("cpio", ["-idmu", "--quiet"], {
					cwd: rootDir,
					input: cpioBytes,
					stdio: ["pipe", "pipe", "ignore"],
				});

				// Overlay freshly built pure-MIT wasys-agent + wasys-wasi from this checkout.
				const scriptSrc = await fsp.readFile(
					path.join(REPO_ROOT, "scripts", "build-base-initramfs.mjs"),
					"utf8",
				);
				const agentMatch = scriptSrc.match(/const WASYS_AGENT_C = String\.raw`([\s\S]*?)`;/);
				const wasiMatch = scriptSrc.match(/const WASYS_WASI_C = String\.raw`([\s\S]*?)`;/);
				assert.ok(agentMatch && wasiMatch, "build-base-initramfs.mjs must define WASYS_AGENT_C and WASYS_WASI_C");

				const agentSrc = path.join(tmpDir, "wasys-agent.c");
				const wasiSrc = path.join(tmpDir, "wasys-wasi.c");
				await fsp.writeFile(agentSrc, agentMatch[1], "utf8");
				await fsp.writeFile(wasiSrc, wasiMatch[1], "utf8");
				compileWasm64Helper(agentSrc, path.join(rootDir, "usr", "bin", "wasys-agent"));
				compileWasm64Helper(wasiSrc, path.join(rootDir, "usr", "bin", "wasys-wasi"));

				const wasmPath = path.join(rootDir, "tmp", "hello.wasm");
				await fsp.mkdir(path.dirname(wasmPath), { recursive: true });
				await fsp.writeFile(wasmPath, buildHelloWasiModule("hello-wasi\n", 42));
				await fsp.chmod(wasmPath, 0o755);

				const fsWasmPath = path.join(rootDir, "tmp", "fs-roundtrip.wasm");
				await fsp.writeFile(fsWasmPath, buildFsRoundTripWasiModule("tmp/wasi-fs.txt", "fs-ok\n"));
				await fsp.chmod(fsWasmPath, 0o755);

				const patchedCpio = path.join(tmpDir, "initramfs.cpio");
				execFileSync(
					"sh",
					["-c", `cd "${rootDir}" && find . -print0 | cpio --null -o --format=newc --quiet > "${patchedCpio}"`],
					{ stdio: "pipe" },
				);

				const runtime = await import(RUNTIME_PATH);
				const initcpio = new Uint8Array(await fsp.readFile(patchedCpio));
				const vm = await createKernel({
					runtime,
					cpus: 1,
					initcpio,
					wasi: true,
				});
				try {
					const res = await vm.exec("/tmp/hello.wasm", []);
					assert.equal(res.code, 42, `expected exit 42, got ${res.code} stderr=${res.stderr}`);
					assert.equal(res.stdout, "hello-wasi\n");
					assert.equal(res.stderr, "");
					assert.ok(vm.wasi, "vm.wasi must remain live while kernel is running");
					assert.equal(vm.wasi.stats.started, 1);
					assert.equal(vm.wasi.stats.failed, 0);
					assert.equal(vm.wasi.stats.requests, 1);

					const fsRes = await vm.exec("/tmp/fs-roundtrip.wasm", []);
					assert.equal(fsRes.code, 0, `expected fs round-trip exit 0, got ${fsRes.code} stderr=${fsRes.stderr}`);
					assert.equal(fsRes.stdout, "fs-ok\n");
					assert.equal(fsRes.stderr, "");
					assert.equal(vm.wasi.stats.started, 2);
					assert.equal(vm.wasi.stats.failed, 0);
					assert.ok(vm.wasi.stats.requests >= 7, `expected >= 7 WASI requests, got ${vm.wasi.stats.requests}`);
				} finally {
					await vm.stop();
				}
			} finally {
				await fsp.rm(tmpDir, { recursive: true, force: true });
			}
		},
	);
}
