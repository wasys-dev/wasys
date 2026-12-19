#!/usr/bin/env node
/**
 * Head-to-head benchmark: `wasys` (vmlinux.wasm + wafex, x86_64 & arm64) vs
 * `@wasys-dev/unkernel` (backend: "unkernel", kwemu).
 *
 * Metrics per candidate:
 *   1. Cold boot to ready (ms): createKernel() plus the first successful /bin/echo.
 *   2. Warm /bin/echo exec: average ms over 5 runs.
 *   3. 4 MiB pipe throughput: exec("cat") with a 4 MiB stdin, MB/s.
 *   4. virtio-fs / MemoryFs 256 KiB read and write throughput (MB/s).
 *   5. CPU integer loop: busybox sh `while` loop, 2000 iterations, ms.
 *
 * Usage: node test/bench-vs-unkernel.mjs [--json-only]
 *
 * Environment:
 *   WASYS_KERNEL_RUNTIME  wafex runtime module (default /tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js)
 *   WASYS_BASE_CPIO_OUT   base initramfs cpio (default /tmp/wasys-swarm-zcode-bench/base.cpio; falls back
 *                         to /tmp/wasys-base-initramfs/wasys-base-<arch>.cpio, or builds one)
 *   UNKERNEL_WASM         kwemu unkernel.wasm path; auto-discovered in the FEX-exp checkout or ~/.cache
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { createKernel } from "../dist/node.js";
import { buildBaseInitramfs } from "../scripts/build-base-initramfs.mjs";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const BASE_CPIO_OUT = process.env.WASYS_BASE_CPIO_OUT ?? "/tmp/wasys-swarm-zcode-bench/base.cpio";
const FEX_UNKERNEL_WASM = "/symlink-mnt/s/VirtualHuman2026/repos/web86/FEX-exp/unkernel/js/unkernel.wasm";
const JSON_OUT = process.env.WASYS_BENCH_JSON ?? "/tmp/wasys-bench-scorecard.json";

const PIPE_BYTES = 4 * 1024 * 1024;
const FS_BYTES = 256 * 1024;
const WARM_RUNS = 5;
const CPU_LOOP_ITERS = 2000;

const mbps = (bytes, ms) => (bytes / (1024 * 1024)) / (ms / 1000);
const now = () => performance.now();

function resolveKernelWasm(p) {
	try {
		return fs.realpathSync(p); // fails on dangling symlinks (the FEX checkout's is often unbuilt)
	} catch {
		return null;
	}
}

async function discoverUnkernelWasm() {
	const fromEnv = process.env.UNKERNEL_WASM;
	if (fromEnv) {
		const r = resolveKernelWasm(fromEnv);
		if (r) return r;
		console.warn(`bench: UNKERNEL_WASM=${fromEnv} does not resolve; searching`);
	}
	const fex = resolveKernelWasm(FEX_UNKERNEL_WASM);
	if (fex) return fex;
	const cacheDir = path.join(os.homedir(), ".cache");
	if (fs.existsSync(cacheDir)) {
		const found = [];
		const visit = (dir, depth) => {
			if (depth > 5 || found.length) return;
			let entries;
			try {
				entries = fs.readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const e of entries) {
				const p = path.join(dir, e.name);
				if (e.isFile() && e.name === "unkernel.wasm") found.push(p);
				else if (e.isDirectory()) visit(p, depth + 1);
				if (found.length) return;
			}
		};
		visit(cacheDir, 0);
		if (found.length) return found[0];
	}
	return null;
}

async function resolveCpio(arch) {
	const candidates = [BASE_CPIO_OUT, `/tmp/wasys-base-initramfs/wasys-base-${arch}.cpio`];
	for (const p of candidates) {
		if (fs.existsSync(p)) return { cpioPath: p, built: false };
	}
	const cpioPath = await buildBaseInitramfs({ arch });
	return { cpioPath, built: true };
}

async function benchCandidate(name, boot) {
	const score = { name, bootToReadyMs: null, warmEchoAvgMs: null, pipe4MiBMBs: null, fsRead256KMBs: null, fsWrite256KMBs: null, cpuLoopMs: null, error: null };
	let vm;
	try {
		// 1. cold boot to ready: createKernel() plus the first exec completing
		const t0 = now();
		vm = await boot();
		const r0 = await vm.exec("/bin/echo", ["bench-ready"]);
		if ((r0.exitCode ?? r0.code) !== 0 || !/bench-ready/.test(r0.stdout)) throw new Error(`first exec failed: ${JSON.stringify(r0.stdout)}`);
		score.bootToReadyMs = round(now() - t0);

		// 2. warm echo, average of WARM_RUNS
		let total = 0;
		for (let i = 0; i < WARM_RUNS; i++) {
			const t = now();
			const r = await vm.exec("/bin/echo", ["warm", String(i)]);
			if ((r.exitCode ?? r.code) !== 0) throw new Error(`warm echo failed: ${JSON.stringify(r)}`);
			total += now() - t;
		}
		score.warmEchoAvgMs = round(total / WARM_RUNS);

		// 3. 4 MiB pipe: stdin -> cat -> stdout
		const pipeInput = new Uint8Array(PIPE_BYTES);
		for (let i = 0; i < pipeInput.length; i++) pipeInput[i] = i & 0xff;
		const t1 = now();
		const cat = await vm.exec("cat", [], { input: pipeInput, encoding: "buffer" });
		const pipeMs = now() - t1;
		if (!Buffer.from(cat.stdout).equals(Buffer.from(pipeInput))) throw new Error("pipe round-trip mismatch");
		score.pipe4MiBMBs = round2(mbps(PIPE_BYTES, pipeMs));

		// 4. virtio-fs / MemoryFs: 256 KiB read then write of a mounted file
		const blob = makeBlob();
		const t2 = now();
		const rd = await vm.exec("cat", ["/mnt/bench/blob.bin"], { encoding: "buffer" });
		const rdMs = now() - t2;
		if (!Buffer.from(rd.stdout).equals(blob)) throw new Error("fs read mismatch");
		score.fsRead256KMBs = round2(mbps(FS_BYTES, rdMs));
		const shell = await vm.exec("sh", ["-c", "echo shell-ok"]).catch(() => null);
		const hasSh = shell && (shell.exitCode ?? shell.code) === 0 && /shell-ok/.test(shell.stdout);
		if (!hasSh) {
			score.notes = "no shell in the base initramfs: fs write and CPU loop metrics skipped";
			return score;
		}
		const t3 = now();
		const wr = await vm.exec("sh", ["-c", "cat > /mnt/bench/out.bin; wc -c < /mnt/bench/out.bin"], { input: new Uint8Array(blob) });
		if ((wr.exitCode ?? wr.code) !== 0 || wr.stdout.trim() !== String(FS_BYTES)) throw new Error(`fs write failed: ${JSON.stringify(wr)}`);
		score.fsWrite256KMBs = round2(mbps(FS_BYTES, now() - t3));

		// 5. CPU integer loop: 2000 shell iterations
		const t4 = now();
		const loop = await vm.exec("sh", ["-c", `i=0; while [ $i -lt ${CPU_LOOP_ITERS} ]; do i=$((i+1)); done; echo $i`]);
		if (loop.stdout.trim() !== String(CPU_LOOP_ITERS)) throw new Error(`loop result: ${JSON.stringify(loop.stdout)}`);
		score.cpuLoopMs = round(now() - t4);
	} catch (e) {
		score.error = `${e.name ?? "Error"}: ${e.message}`;
	} finally {
		await vm?.stop().catch(() => {});
	}
	return score;
}

const round = (x) => Math.round(x * 100) / 100;
const round2 = (x) => Math.round(x * 100) / 100;

function makeBlob() {
	const blob = Buffer.alloc(FS_BYTES);
	for (let i = 0; i < blob.length; i++) blob[i] = 32 + ((i * 7 + 3) % 95); // ASCII: FsTree mounts strings as UTF-8
	return blob;
}

async function main() {
	const jsonOnly = process.argv.includes("--json-only");
	const candidates = [];

	const runtimeOk = fs.existsSync(RUNTIME_PATH);
	if (runtimeOk) {
		const runtime = await import(RUNTIME_PATH);
		for (const arch of ["x86_64", "arm64"]) {
			const { cpioPath, built } = await resolveCpio(arch);
			if (!jsonOnly) console.log(`bench: ${arch} initramfs: ${cpioPath}${built ? " (freshly built)" : ""}`);
			const initcpio = new Uint8Array(await fsp.readFile(cpioPath));
			candidates.push({
				name: `wasys-wafex-${arch}`,
				boot: () => createKernel({ runtime, cpus: 1, initcpio, mounts: { "/mnt/bench": { "blob.bin": fsBlob() } } }),
			});
		}
	} else {
		console.warn(`bench: wasys runtime missing (${RUNTIME_PATH}); skipping wasys candidates`);
	}

	const kwemuWasm = await discoverUnkernelWasm();
	if (kwemuWasm) {
		if (!jsonOnly) console.log(`bench: kwemu unkernel.wasm: ${kwemuWasm}`);
		candidates.push({
			name: "unkernel-kwemu",
			boot: () => createKernel({ backend: "unkernel", cpus: 1, kernel: kwemuWasm, mounts: { "/mnt/bench": { "blob.bin": fsBlob() } } }),
		});
	} else {
		console.warn("bench: no local unkernel.wasm found (FEX-exp checkout or ~/.cache); skipping kwemu candidate");
	}

	// ASCII-only pattern: FsTree mounts strings as UTF-8, so the bytes must stay 1 byte per char
	function fsBlob() {
		return Buffer.from(makeBlob()).toString("latin1");
	}

	function makeBlob() {
		const blob = Buffer.alloc(FS_BYTES);
		for (let i = 0; i < blob.length; i++) blob[i] = 32 + ((i * 7 + 3) % 95);
		return blob;
	}

	const scorecard = { date: new Date().toISOString(), node: process.version, cpus: os.cpus().length, candidates: [] };
	for (const c of candidates) {
		if (!jsonOnly) console.log(`bench: running ${c.name} ...`);
		const score = await benchCandidate(c.name, c.boot);
		scorecard.candidates.push(score);
		if (!jsonOnly) {
			for (const [k, v] of Object.entries(score)) if (k !== "name") console.log(`  ${k}: ${v ?? "n/a"}`);
		}
	}

	await fsp.writeFile(JSON_OUT, `${JSON.stringify(scorecard, null, 2)}\n`);
	if (!jsonOnly) {
		const cols = ["name", "bootToReadyMs", "warmEchoAvgMs", "pipe4MiBMBs", "fsRead256KMBs", "fsWrite256KMBs", "cpuLoopMs"];
		console.log("\nScorecard (see also " + JSON_OUT + "):");
		console.log(cols.join("\t"));
		for (const s of scorecard.candidates) console.log(cols.map((c) => s[c] ?? "-").join("\t"));
	} else {
		console.log(JSON.stringify(scorecard, null, 2));
	}
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
