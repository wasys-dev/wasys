#!/usr/bin/env node
/**
 * Head-to-head benchmark: `wasys` (vmlinux.wasm + wafex, x86_64 & arm64) vs
 * `@wasys-dev/unkernel` (backend: "unkernel", kwemu, arm64 guest).
 *
 * Two scorecard sections per candidate:
 *   End-to-end runtime metrics (include spawn/exec overhead):
 *     1. Cold boot to ready (ms): createKernel() plus the first successful /bin/echo.
 *     2. Warm /bin/echo exec: average ms over 5 runs.
 *     3. 4 MiB pipe throughput: exec("cat") with a 4 MiB stdin over vsock, MB/s.
 *     4. virtio-fs / MemoryFs 256 KiB read and write throughput (MB/s).
 *     5. CPU integer loop: busybox sh `while` loop, 2000 iterations, ms.
 *   Pure in-guest metrics (static -O2 C binaries timed with clock_gettime inside
 *   the guest, so host spawn/exec overhead is 0 ms):
 *     6. cpu50m: 50M integer/ALU loop (sum/xor/xorshift/mul), ms.
 *     7. crc4m: CRC32 over a 4 MiB buffer, ms.
 *     8. memcpy64m: 64 MiB of memcpy, ms (and MB/s).
 *     9. fsrw: sequential 4 MiB virtio-fs/9p read then write, MB/s.
 *    10. pipe4m: in-guest fork+pipe 4 MiB round trip, MB/s (pure kernel pipe).
 *
 * Usage: node test/bench-vs-unkernel.mjs [--json-only] [--zygote] [--guest-trials N]
 *
 * Environment:
 *   WASYS_KERNEL_RUNTIME  path to the wafex runtime module
 *   WASYS_BASE_CPIO_OUT   optional base initramfs candidate, checked for each architecture
 *   UNKERNEL_WASM         kwemu unkernel.wasm path; also searches the sibling checkout or ~/.cache
 *   BENCH_SKIP_COMPILE    set to reuse binaries from a previous run (kept in BENCH_WORK_DIR)
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";

import { assertElfArch, assertInitramfsArch, buildBaseInitramfs, DEFAULT_ROOTFS_TEMPLATE, isCachedCpioFresh, readInitramfsEntries } from "../scripts/build-base-initramfs.mjs";

let MemoryFs, createKernel;
const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ? path.resolve(process.env.WASYS_KERNEL_RUNTIME) : null;
const BASE_CPIO_OUT = process.env.WASYS_BASE_CPIO_OUT ? path.resolve(process.env.WASYS_BASE_CPIO_OUT) : null;
const SIBLING_UNKERNEL_WASM = fileURLToPath(new URL("../../unkernel/js/unkernel.wasm", import.meta.url));
const JSON_OUT = process.env.WASYS_BENCH_JSON ?? path.join(os.tmpdir(), "wasys-bench-scorecard.json");
const WORK_DIR = process.env.BENCH_WORK_DIR ?? path.join(os.tmpdir(), "wasys-bench-vs-unkernel");
const COMPILE = !process.env.BENCH_SKIP_COMPILE;

const PIPE_BYTES = 4 * 1024 * 1024;
const FS_BYTES = 256 * 1024;
const BIG_FS_BYTES = 4 * 1024 * 1024;
const WARM_RUNS = 5;
const CPU_LOOP_ITERS = 2000;

const CC = { x86_64: "gcc", arm64: "aarch64-linux-gnu-gcc" };
const BENCH_NAMES = ["cpu50m", "crc4m", "memcpy64m", "fsrw", "pipe4m"];

// Optional pass-through for warm-exec measurements: some wafex runtimes read
// WAFEX_PERSISTENT_BLOCK_CACHE_DIR from the environment at import time, so it
// must already be exported here; it lands in the scorecard metadata either way.
const BLOCK_CACHE_DIR = process.env.WAFEX_PERSISTENT_BLOCK_CACHE_DIR;
if (BLOCK_CACHE_DIR) process.env.WAFEX_PERSISTENT_BLOCK_CACHE_DIR = BLOCK_CACHE_DIR;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mbps = (bytes, ms) => (bytes / (1024 * 1024)) / (ms / 1000);
const now = () => performance.now();
const round = (x) => Math.round(x * 100) / 100;
const round2 = (x) => Math.round(x * 100) / 100;

// ---------------------------------------------------------------------------
// In-guest C micro-benchmarks, compiled static -O2 per architecture and mounted
// through MemoryFs. Each program times itself with CLOCK_MONOTONIC inside the
// guest and prints "<TAG> <value>" lines the host parses.
// ---------------------------------------------------------------------------

const C_TIMING = String.raw`
// Integer nanoseconds only: no floating point in the guest binaries (the
// wafex FEX build cannot execute some SIMD FP instructions like scvtf).
static unsigned long long bench_now_ns(void) {
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return ts.tv_sec * 1000000000ULL + ts.tv_nsec;
}`;

const C_SOURCES = {
	cpu50m: String.raw`
#include <stdio.h>
#include <time.h>
${C_TIMING}
int main(void) {
	unsigned long long sum = 0, x = 0x9e3779b97f4a7c15ULL, m = 1;
	unsigned long long t0 = bench_now_ns();
	for (int i = 1; i <= 50000000; i++) {
		sum += (unsigned)i;
		x ^= x << 13; x ^= x >> 7; x ^= x << 17;
		m *= (unsigned long long)(i | 1);
	}
	unsigned long long t1 = bench_now_ns();
	printf("CPU50M_NS %llu %llu\n", t1 - t0, (unsigned long long)(sum ^ x ^ m));
	return 0;
}
`,
	crc4m: String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
${C_TIMING}
static unsigned crc32_of(const unsigned char *p, size_t n) {
	unsigned crc = 0xffffffffu;
	for (size_t i = 0; i < n; i++) {
		crc ^= p[i];
		for (int k = 0; k < 8; k++) crc = (crc >> 1) ^ (0xedb88320u & -(crc & 1));
	}
	return ~crc;
}
int main(void) {
	size_t n = 4 * 1024 * 1024;
	unsigned char *buf = malloc(n);
	for (size_t i = 0; i < n; i++) buf[i] = (unsigned char)(i * 131 + 7);
	unsigned long long t0 = bench_now_ns();
	unsigned crc = crc32_of(buf, n);
	unsigned long long t1 = bench_now_ns();
	printf("CRC4M_NS %llu %08x\n", t1 - t0, crc);
	free(buf);
	return 0;
}
`,
	memcpy64m: String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
${C_TIMING}
int main(void) {
	size_t chunk = 8 * 1024 * 1024;
	unsigned char *src = malloc(chunk), *dst = malloc(chunk);
	unsigned long long sum = 0;
	for (size_t i = 0; i < chunk; i++) src[i] = (unsigned char)(i * 31 + 11);
	unsigned long long t0 = bench_now_ns();
	for (int rep = 0; rep < 8; rep++) { memcpy(dst, src, chunk); dst[rep * 1024] ^= 0xff; }
	unsigned long long t1 = bench_now_ns();
	for (size_t i = 0; i < chunk; i += 4096) sum += dst[i];
	printf("MEMCPY64M_NS %llu SUM %llu\n", t1 - t0, sum);
	free(src); free(dst);
	return 0;
}
`,
	fsrw: String.raw`
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
${C_TIMING}
#define N (4 * 1024 * 1024)
int main(int argc, char **argv) {
	if (argc < 3) { printf("FSRW_ERR usage\n"); return 1; }
	char *buf = malloc(256 * 1024);
	unsigned long long sum = 0;
	unsigned long long t0 = bench_now_ns();
	int fd = open(argv[1], O_RDONLY);
	if (fd < 0) { printf("FSRW_ERR read open\n"); return 1; }
	size_t got = 0;
	ssize_t r;
	while ((r = read(fd, buf, 256 * 1024)) > 0) {
		for (ssize_t i = 0; i < r; i++) sum += (unsigned char)buf[i];
		got += (size_t)r;
	}
	close(fd);
	unsigned long long t1 = bench_now_ns();
	if (got != N) { printf("FSRW_ERR short read %zu\n", got); return 1; }
	fd = open(argv[2], O_WRONLY | O_CREAT | O_TRUNC, 0644);
	if (fd < 0) { printf("FSRW_ERR write open\n"); return 1; }
	memset(buf, 0x5a, 256 * 1024);
	size_t put = 0;
	while (put < N) { ssize_t w = write(fd, buf, 256 * 1024); if (w <= 0) break; put += (size_t)w; }
	close(fd);
	unsigned long long t2 = bench_now_ns();
	if (put != N) { printf("FSRW_ERR short write %zu\n", put); return 1; }
	printf("FSREAD4M_NS %llu\n", t1 - t0);
	printf("FSWRITE4M_NS %llu\n", t2 - t1);
	printf("FSREAD_SUM %llu\n", sum);
	free(buf);
	return 0;
}
`,
	pipe4m: String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
${C_TIMING}
#define N (4 * 1024 * 1024)
int main(void) {
	int fds[2];
	if (pipe(fds) != 0) { printf("PIPE4M_ERR pipe\n"); return 1; }
	unsigned long long t0 = bench_now_ns();
	pid_t pid = fork();
	if (pid == 0) {
		close(fds[0]);
		char *buf = malloc(64 * 1024);
		memset(buf, 0x42, 64 * 1024);
		size_t put = 0;
		while (put < N) { ssize_t w = write(fds[1], buf, 64 * 1024); if (w <= 0) break; put += (size_t)w; }
		close(fds[1]);
		_exit(0);
	}
	close(fds[1]);
	char *buf = malloc(64 * 1024);
	size_t got = 0;
	ssize_t r;
	while ((r = read(fds[0], buf, 64 * 1024)) > 0) got += (size_t)r;
	close(fds[0]);
	unsigned long long t1 = bench_now_ns();
	waitpid(pid, NULL, 0);
	if (got != N) { printf("PIPE4M_ERR short %zu\n", got); return 1; }
	printf("PIPE4M_NS %llu\n", t1 - t0);

	/* Second phase: pre-forked pure pipe throughput (fork + malloc excluded). */
	int nf_data[2], nf_rdy[2], nf_go[2];
	if (pipe(nf_data) != 0 || pipe(nf_rdy) != 0 || pipe(nf_go) != 0) {
		printf("PIPE4M_ERR nofork pipe\n");
		free(buf);
		return 1;
	}
	pid_t nf_pid = fork();
	if (nf_pid == 0) {
		close(nf_data[0]);
		close(nf_rdy[0]);
		close(nf_go[1]);
		char *cbuf = malloc(64 * 1024);
		memset(cbuf, 0x42, 64 * 1024);
		char sig = 1;
		(void)write(nf_rdy[1], &sig, 1);
		close(nf_rdy[1]);
		(void)read(nf_go[0], &sig, 1);
		close(nf_go[0]);
		size_t put = 0;
		while (put < N) { ssize_t w = write(nf_data[1], cbuf, 64 * 1024); if (w <= 0) break; put += (size_t)w; }
		close(nf_data[1]);
		_exit(0);
	}
	close(nf_data[1]);
	close(nf_rdy[1]);
	close(nf_go[0]);
	char sig = 0;
	(void)read(nf_rdy[0], &sig, 1);
	close(nf_rdy[0]);
	unsigned long long t2 = bench_now_ns();
	sig = 1;
	(void)write(nf_go[1], &sig, 1);
	close(nf_go[1]);
	size_t nf_got = 0;
	while ((r = read(nf_data[0], buf, 64 * 1024)) > 0) nf_got += (size_t)r;
	close(nf_data[0]);
	unsigned long long t3 = bench_now_ns();
	waitpid(nf_pid, NULL, 0);
	if (nf_got != N) { printf("PIPE4M_ERR nofork short %zu\n", nf_got); free(buf); return 1; }
	printf("PIPE4M_NOFORK_NS %llu\n", t3 - t2);
	free(buf);
	return 0;
}
`,
};

// The wasys virtio-fs adapter serves every mounted regular file as 0o100644
// (src/core/runtime-adapter.ts), so executables cannot run from mounts there.
// Instead the bench binaries and the 4 MiB blob are appended straight into the
// base initramfs cpio (newc format, mode 0o100755) at /bin and /bench.
// kwemu (backend: "unkernel") propagates modes over its 9p mounts, so it keeps
// a MemoryFs mount.

function cpioEntry(name, data, mode, ino) {
	const nameBytes = Buffer.from(`${name}\0`);
	const header = Buffer.alloc(110, 0x30);
	header.write("070701", 0, "latin1");
	const fields = [ino, mode, 0, 0, 1, 0, data.length, 3, 1, 0, 0, nameBytes.length, 0];
	fields.forEach((v, i) => header.write(v.toString(16).padStart(8, "0"), 6 + i * 8, "latin1"));
	const pad = (n) => Buffer.alloc((4 - (n % 4)) % 4);
	return Buffer.concat([header, nameBytes, pad(110 + nameBytes.length), data, pad(data.length)]);
}

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

export async function appendBenchToCpio(arch, cpioPath, binDir, { workDir = WORK_DIR, reuse = !COMPILE } = {}) {
	const outPath = path.join(workDir, `wasys-base-${arch}-bench.cpio`);
	const stampPath = `${outPath}.json`;
	let base = await fsp.readFile(cpioPath);
	// A base cpio built with gzip (buildBaseInitramfs compress or a pre-built .cpio
	// on disk) must be inflated before the TRAILER splice; the kernel also accepts
	// plain cpio, so we always write the appended archive uncompressed.
	if (base[0] === 0x1f && base[1] === 0x8b) base = zlib.gunzipSync(base);
	assertInitramfsArch(base, arch);
	const entries = readInitramfsEntries(base);
	for (const name of [...BENCH_NAMES.map((n) => `bin/${n}`), "bench/blob4m.bin"]) {
		if (entries.has(name)) throw new Error(`Base initramfs already contains ${name}: ${cpioPath}`);
	}
	if (entries.has("bench") && (entries.get("bench").mode & 0xf000) !== 0x4000) {
		throw new Error("Base initramfs bench path is not a directory");
	}
	const binaries = await Promise.all(BENCH_NAMES.map(async (name) => {
		const bytes = await fsp.readFile(path.join(binDir, name));
		assertElfArch(bytes, arch, name);
		return bytes;
	}));
	const fingerprint = sha256(Buffer.from(JSON.stringify([1, sha256(base), ...binaries.map(sha256)])));
	const required = ["/bin/true", "/bin/echo", ...BENCH_NAMES.map((n) => `/bin/${n}`)];
	if (reuse) {
		try {
			const stamp = JSON.parse(await fsp.readFile(stampPath, "utf8"));
			const cached = await fsp.readFile(outPath);
			if (stamp.fingerprint === fingerprint && stamp.imageHash === sha256(cached)) {
				assertInitramfsArch(cached, arch, required);
				return outPath;
			}
		} catch {
			// Missing, corrupt or stale cache: rebuild below.
		}
	}
	const idx = base.lastIndexOf("TRAILER!!!\0");
	if (idx < 110 || base.toString("ascii", idx - 110, idx - 104) !== "070701") {
		throw new Error(`Invalid trailer in ${cpioPath}`);
	}
	const head = base.subarray(0, idx - 110); // drop the trailer's header too
	const parts = [head];
	let ino = 100000;
	for (let i = 0; i < BENCH_NAMES.length; i++) {
		parts.push(cpioEntry(`bin/${BENCH_NAMES[i]}`, binaries[i], 0o100755, ++ino));
	}
	if (!entries.has("bench")) parts.push(cpioEntry("bench", Buffer.alloc(0), 0o40755, ++ino));
	parts.push(cpioEntry("bench/blob4m.bin", makeBlob4m(), 0o100644, ++ino));
	parts.push(cpioEntry("TRAILER!!!", Buffer.alloc(0), 0, ++ino));
	const out = Buffer.concat(parts);
	assertInitramfsArch(out, arch, required);
	await fsp.mkdir(path.dirname(outPath), { recursive: true });
	const tmp = await fsp.mkdtemp(path.join(path.dirname(outPath), ".bench-"));
	try {
		await fsp.writeFile(path.join(tmp, "image"), out);
		await fsp.writeFile(path.join(tmp, "stamp"), JSON.stringify({ fingerprint, imageHash: sha256(out) }));
		await fsp.rename(path.join(tmp, "image"), outPath);
		await fsp.rename(path.join(tmp, "stamp"), stampPath);
	} finally {
		await fsp.rm(tmp, { recursive: true, force: true });
	}
	return outPath;
}

async function compileBenchBins(arch) {
	const outDir = path.join(WORK_DIR, `bins-${arch}`);
	const srcDir = path.join(WORK_DIR, "src");
	await fsp.mkdir(outDir, { recursive: true });
	await fsp.mkdir(srcDir, { recursive: true });
	for (const [name, src] of Object.entries(C_SOURCES)) {
		const srcPath = path.join(srcDir, `${name}-${arch}.c`);
		const stampPath = `${srcPath}.sha256`;
		const outPath = path.join(outDir, name);
		const srcHash = crypto.createHash("sha256").update(src).digest("hex").slice(0, 16);
		let prevHash = null;
		try {
			prevHash = fs.readFileSync(stampPath, "utf8").trim();
		} catch {
			// no stamp yet; fall back to recompiling
		}
		let validElf = false;
		try {
			assertElfArch(await fsp.readFile(outPath), arch, name);
			validElf = true;
		} catch {}
		if (!validElf || (COMPILE && prevHash !== srcHash)) {
			await fsp.writeFile(srcPath, src);
			// arm64: plain armv8-a, no vectorization — the wafex FEX build cannot
			// execute some SIMD instructions the compiler would otherwise emit
			// (scvtf, NEON-vectorized CRC loops)
			const extra = arch === "arm64" ? ["-march=armv8-a", "-fno-tree-vectorize"] : [];
			execFileSync(CC[arch], ["-O2", "-static", ...extra, srcPath, "-o", outPath], { stdio: "pipe" });
			await fsp.chmod(outPath, 0o755);
			await fsp.writeFile(stampPath, `${srcHash}\n`);
		}
		assertElfArch(await fsp.readFile(outPath), arch, name);
	}
	return outDir;
}

function makeBlob4m() {
	const blob = Buffer.alloc(BIG_FS_BYTES);
	for (let i = 0; i < blob.length; i++) blob[i] = (i * 131 + 7) & 0xff;
	return blob;
}

async function makeBenchMount(arch, binDir) {
	const mfs = new MemoryFs();
	const blob4m = makeBlob4m();
	await mfs.writeFile("/blob4m.bin", blob4m);
	let sum = 0n;
	for (let i = 0; i < blob4m.length; i++) sum += BigInt(blob4m[i]);
	for (const name of ["cpu50m", "crc4m", "memcpy64m", "fsrw", "pipe4m"]) {
		const bin = await fsp.readFile(path.join(binDir, name));
		await mfs.writeFile(`/${name}`, bin);
		try {
			await mfs.setattr(`/${name}`, { mode: 0o755 });
		} catch {
			// older MemoryFs: setattr may not take a mode; exec bit set via writeFile default
		}
	}
	return { mfs, fsSum: sum.toString() };
}

const NS_BENCH = { CPU50M_NS: null, CRC4M_NS: null, MEMCPY64M_NS: 64, FSREAD4M_NS: 4, FSWRITE4M_NS: 4, PIPE4M_NS: 4, PIPE4M_NOFORK_NS: 4 };

function parseGuestTags(stdout, out) {
	for (const m of stdout.matchAll(/(CPU50M_NS|CRC4M_NS|MEMCPY64M_NS|FSREAD4M_NS|FSWRITE4M_NS|PIPE4M_NS|PIPE4M_NOFORK_NS)\s+(\d+)/g)) {
		const ns = Number(m[2]);
		const tag = m[1].replace("_NS", "_MS");
		out[tag] = round2(ns / 1e6);
		const mb = NS_BENCH[m[1]];
		if (mb && ns > 0) out[`${m[1].replace("_NS", "")}_MBPS`] = round2(mb / (ns / 1e9));
	}
	const sum = stdout.match(/FSREAD_SUM (\d+)/);
	if (sum) out.FSREAD_SUM = sum[1];
	const err = stdout.match(/FSRW_ERR (.+)/) ?? stdout.match(/PIPE4M_ERR (.+)/);
	if (err) out.guestBenchError = err[1];
}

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
	const fex = resolveKernelWasm(SIBLING_UNKERNEL_WASM);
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

export async function resolveCpio(arch, { baseCandidate = BASE_CPIO_OUT, workDir = WORK_DIR, rootfsTemplate = DEFAULT_ROOTFS_TEMPLATE } = {}) {
	const freshInputs = [
		rootfsTemplate,
		path.join(rootfsTemplate, "FEX"),
		path.join(rootfsTemplate, "FEXServer"),
		new URL("../scripts/build-base-initramfs.mjs", import.meta.url),
	];
	const localPath = path.join(workDir, `base-${arch}.cpio`);
	const candidates = [baseCandidate, localPath, path.join(os.tmpdir(), "wasys-base-initramfs", `wasys-base-${arch}.cpio`)].filter(Boolean);
	for (const p of candidates) {
		if (isCachedCpioFresh(p, freshInputs, arch)) {
			const entries = readInitramfsEntries(await fsp.readFile(p));
			if (!BENCH_NAMES.some((n) => entries.has(`bin/${n}`)) && !entries.has("bench/blob4m.bin")) {
				return { cpioPath: p, built: false };
			}
		}
	}
	// compress: false — appendBenchToCpio splices a raw newc TRAILER, which only
	// works on an uncompressed cpio (buildBaseInitramfs ignores unknown opts on
	// versions without gzip support)
	const cpioPath = await buildBaseInitramfs({ arch, rootfsTemplate, compress: false, outPath: localPath });
	return { cpioPath, built: true };
}

function parseGuestTrials(argv) {
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--guest-trials") {
			const n = Number(argv[i + 1]);
			if (!Number.isInteger(n) || n < 1) throw new Error(`invalid --guest-trials value: ${argv[i + 1]}`);
			return n;
		}
		if (a.startsWith("--guest-trials=")) {
			const v = a.slice("--guest-trials=".length);
			const n = Number(v);
			if (!Number.isInteger(n) || n < 1) throw new Error(`invalid --guest-trials value: ${v}`);
			return n;
		}
	}
	return 1;
}

function summarizeTrials(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
	return {
		median,
		min: sorted[0],
		max: sorted[sorted.length - 1],
		trials: sorted.length,
	};
}

async function benchCandidate(name, boot, progs = {}, gzBoot = null, guestTrials = 1) {
	const score = {
		name,
		// end-to-end runtime metrics (spawn/exec overhead included)
		bootToReadyMs: null, bootToInitReadyMs: null, initReadyNote: null, warmEchoAvgMs: null, warmEchoCacheAvgMs: null, wfxbcFileCount: null,
		pipe4MiBMBs: null, spawnPipe4MiBMBs: null, vsockPipe4MiBMBs: null, fsRead256KMBs: null, fsWrite256KMBs: null, cpuLoopMs: null,
		// pure in-guest metrics (timed inside the guest, 0 ms spawn noise)
		CPU50M_MS: null, CRC4M_MS: null, MEMCPY64M_MS: null, MEMCPY64M_MBPS: null,
		FSREAD4M_MBPS: null, FSWRITE4M_MBPS: null, PIPE4M_MBPS: null, PIPE4M_NOFORK_MBPS: null,
		error: null, notes: null, guestBenchError: null,
	};
	let vm;
	try {
		// 0. bootToInitReadyMs: gzip -1 compressed base initramfs, timed from
		// createKernel() to the WASYS_BASE_READY console marker — no first exec in
		// the number (kwemu boots its own bundled base, so it reports time to
		// first console output instead)
		if (gzBoot) {
			const attempt = async (useGz) => {
				const t = now();
				let marker = "";
				let done = false;
				const cb = (b) => {
					if (!done) marker += new TextDecoder().decode(b);
					if (marker.includes("WASYS_BASE_READY")) done = true;
				};
				const vm0 = await gzBoot(cb, useGz);
				const dl = Date.now() + 30000;
				while (!done && Date.now() < dl) await sleep(20);
				await vm0.stop().catch(() => {});
				if (!done) throw new Error(useGz ? "no WASYS_BASE_READY marker (gzipped initcpio)" : "no WASYS_BASE_READY marker");
				return round(now() - t);
			};
			try {
				score.bootToInitReadyMs = await attempt(true);
			} catch (e) {
				score.bootToInitReadyMs = await attempt(false);
				score.initReadyNote = `gzip -1 initcpio unusable on this kernel generation (${String(e.message).slice(0, 80)}); raw-cpio init-ready reported`;
			}
		}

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

		// 2b. warm echo with the persistent block cache (only when the env is set):
		// the env goes into the guest exec, wafex writes .wfxbc entries under the dir
		if (BLOCK_CACHE_DIR) {
			const cacheEnv = { WAFEX_PERSISTENT_BLOCK_CACHE_DIR: "/tmp/.wafex-cache" };
			let cacheTotal = 0;
			for (let i = 0; i < WARM_RUNS; i++) {
				const t = now();
				const r = await vm.exec("/bin/echo", [`cached-${i}`], { env: cacheEnv });
				if ((r.exitCode ?? r.code) !== 0) throw new Error(`cached echo failed: ${JSON.stringify(r)}`);
				cacheTotal += now() - t;
			}
			score.warmEchoCacheAvgMs = round(cacheTotal / WARM_RUNS);
			try {
				const cnt = await vm.exec("sh", ["-c", "ls /tmp/.wafex-cache 2>/dev/null | wc -l"]);
				if ((cnt.exitCode ?? cnt.code) === 0) score.wfxbcFileCount = Number(cnt.stdout.trim()) || 0;
			} catch {
				// no shell in this base initramfs: the count needs ls/wc
				score.wfxbcFileCount = null;
			}
		}

		// 3. 4 MiB pipe: stdin -> cat -> stdout over vsock (end-to-end)
		const pipeInput = new Uint8Array(PIPE_BYTES);
		for (let i = 0; i < pipeInput.length; i++) pipeInput[i] = i & 0xff;
		const t1 = now();
		const cat = await vm.exec("cat", [], { input: pipeInput, encoding: "buffer" });
		const pipeMs = now() - t1;
		if (!Buffer.from(cat.stdout).equals(Buffer.from(pipeInput))) throw new Error("pipe round-trip mismatch");
		score.pipe4MiBMBs = round2(mbps(PIPE_BYTES, pipeMs));

		// 3c. 4 MiB duplex through the kwbox/vsock host-command path: a `vpipe`
		// host command reads 4 MiB from stdin and echoes it back (8 MiB on the wire)
		try {
			const t = now();
			// host command reading 4 MiB on stdin and echoing it back (8 MiB on the
			// vsock wire); input comes from the host, so no guest file is needed
			const vp = await vm.exec("vpipe", [], { input: makeBlob4m() });
			const ms = now() - t;
			if ((vp.exitCode ?? vp.code) !== 0 || vp.stdout.length !== BIG_FS_BYTES) {
				throw new Error(`vpipe failed rc=${vp.exitCode ?? vp.code} bytes=${vp.stdout.length}`);
			}
			score.vsockPipe4MiBMBs = round2((BIG_FS_BYTES * 2) / (1024 * 1024) / (ms / 1000));
		} catch (e) {
			score.guestBenchError = score.guestBenchError ?? `vpipe: ${e.message}`;
		}

		// 3b. head-to-head vsock/command pipe throughput through a spawned cat:
		// 4 MiB streamed through the spawn's stdin and read back on its stdout
		try {
			const sp = await vm.spawn("cat", [], { pty: false });
			const reader = sp.stdout.getReader();
			const writer = sp.stdin.getWriter();
			const chunk = pipeInput.subarray(0, 64 * 1024);
			let got = 0;
			const t1b = now();
			const done = sp.ended.catch(() => {});
			(async () => {
				for (let off = 0; off < PIPE_BYTES; off += chunk.length) await writer.write(chunk);
				await writer.close();
			})().catch(() => {});
			while (true) {
				const { value, done: rdDone } = await reader.read();
				if (rdDone) break;
				got += value.length;
			}
			reader.releaseLock();
			await Promise.race([done, sleep(5000)]);
			score.spawnPipe4MiBMBs = round2(mbps(got, now() - t1b));
		} catch {
			// spawn-stream plumbing not available on this backend/generation
		}

		// 4. virtio-fs / MemoryFs: 256 KiB read then write of a mounted file (end-to-end)
		const blob = makeBlob();
		const t2 = now();
		const rd = await vm.exec("cat", ["/mnt/bench/blob.bin"], { encoding: "buffer" });
		const rdMs = now() - t2;
		if (!Buffer.from(rd.stdout).equals(blob)) throw new Error("fs read mismatch");
		score.fsRead256KMBs = round2(mbps(FS_BYTES, rdMs));
		const shell = await vm.exec("sh", ["-c", "echo shell-ok"]).catch(() => null);
		const hasSh = shell && (shell.exitCode ?? shell.code) === 0 && /shell-ok/.test(shell.stdout);
		if (!hasSh) {
			score.notes = "no shell in the base initramfs: e2e fs write and CPU loop metrics skipped";
		}
		if (hasSh) {
			const t3 = now();
			const wr = await vm.exec("sh", ["-c", "cat > /mnt/bench/out.bin; wc -c < /mnt/bench/out.bin"], { input: new Uint8Array(blob) });
			if ((wr.exitCode ?? wr.code) !== 0 || wr.stdout.trim() !== String(FS_BYTES)) throw new Error(`fs write failed: ${JSON.stringify(wr)}`);
			score.fsWrite256KMBs = round2(mbps(FS_BYTES, now() - t3));

			// 5. CPU integer loop: 2000 shell iterations
			const t4 = now();
			const loop = await vm.exec("sh", ["-c", `i=0; while [ $i -lt ${CPU_LOOP_ITERS} ]; do i=$((i+1)); done; echo $i`]);
			if (loop.stdout.trim() !== String(CPU_LOOP_ITERS)) throw new Error(`loop result: ${JSON.stringify(loop.stdout)}`);
			score.cpuLoopMs = round(now() - t4);
		}

		// 6-10. pure in-guest C micro-benchmarks (timed inside the guest)
		const trialBuckets = guestTrials > 1 ? new Map() : null;
		for (const prog of ["cpu50m", "crc4m", "memcpy64m", "fsrw", "pipe4m"]) {
			const where = progs[prog];
			if (!where) throw new Error(`no ${prog} binary for this candidate`);
			for (let t = 0; t < guestTrials; t++) {
				const r = await vm.exec(where.bin, where.args ?? []);
				if ((r.exitCode ?? r.code) !== 0) throw new Error(`${prog} failed: ${JSON.stringify(r)} ${r.stderr ?? ""}`);
				if (guestTrials === 1) {
					parseGuestTags(r.stdout, score);
				} else {
					const single = {};
					parseGuestTags(r.stdout, single);
					for (const [k, v] of Object.entries(single)) {
						if (typeof v === "number" && Number.isFinite(v)) {
							let arr = trialBuckets.get(k);
							if (!arr) { arr = []; trialBuckets.set(k, arr); }
							arr.push(v);
						} else {
							score[k] = v;
						}
					}
				}
			}
		}
		if (trialBuckets && trialBuckets.size > 0) {
			score.guestTrialStats = {};
			for (const [k, values] of trialBuckets) {
				const st = summarizeTrials(values);
				score[k] = st.median;
				score.guestTrialStats[k] = st;
			}
		}
	} catch (e) {
		score.error = `${e.name ?? "Error"}: ${e.message}`;
	} finally {
		await vm?.stop().catch(() => {});
	}
	return score;
}

function makeBlob() {
	const blob = Buffer.alloc(FS_BYTES);
	for (let i = 0; i < blob.length; i++) blob[i] = 32 + ((i * 7 + 3) % 95); // ASCII: FsTree mounts strings as UTF-8
	return blob;
}

async function main() {
	({ MemoryFs, createKernel } = await import("../dist/node.js"));
	const jsonOnly = process.argv.includes("--json-only");
	const includeZygote = process.argv.includes("--zygote") || process.env.WASYS_BENCH_ZYGOTE === "1";
	const guestTrials = parseGuestTrials(process.argv.slice(2));
	const candidates = [];
	const binDirs = {};
	for (const arch of ["x86_64", "arm64"]) {
		binDirs[arch] = await compileBenchBins(arch);
	}

	// ASCII-only pattern: FsTree mounts strings as UTF-8, so the bytes must stay 1 byte per char
	const fsBlob = () => Buffer.from(makeBlob()).toString("latin1");

	// 4 MiB duplex host command for the kwbox/vsock path: reads all of stdin,
	// echoes it back on stdout (8 MiB total on the vsock wire per run)
	const vpipeCommand = async (c) => {
		const reader = c.stdin.getReader();
		const writer = c.stdout.getWriter();
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			await writer.write(value);
		}
		return 0;
	};

	const runtimeOk = RUNTIME_PATH && fs.existsSync(RUNTIME_PATH);
	if (runtimeOk) {
		const runtime = await import(pathToFileURL(RUNTIME_PATH).href);
		for (const arch of ["x86_64", "arm64"]) {
			const { cpioPath, built } = await resolveCpio(arch);
			if (!jsonOnly) console.log(`bench: ${arch} initramfs: ${cpioPath}${built ? " (freshly built)" : ""}`);
			let initcpio;
			const progs = { blobPath: "/bench/blob4m.bin" };
			if (binDirs[arch]) {
				const benchCpio = await appendBenchToCpio(arch, cpioPath, binDirs[arch]);
				initcpio = new Uint8Array(await fsp.readFile(benchCpio));
				for (const name of ["cpu50m", "crc4m", "memcpy64m", "fsrw", "pipe4m"]) {
					progs[name] = { bin: `/bin/${name}`, args: name === "fsrw" ? ["/bench/blob4m.bin", "/bench/out4m.bin"] : [] };
				}
			} else {
				initcpio = new Uint8Array(await fsp.readFile(cpioPath));
			}
			// gzip -1 compressed variant for the init-ready probe. NOTE: on current
			// kernel generations a gzipped initcpio can fail to boot ("kernel exited"),
			// so the probe falls back to the raw cpio and records a note.
			const gzInitcpio = zlib.gzipSync(Buffer.from(initcpio), { level: 1 });
			const gzBoot = (onOutput, useGz) =>
				createKernel({ runtime, cpus: 1, initcpio: useGz ? new Uint8Array(gzInitcpio) : initcpio, onOutput, log: () => {} });
			candidates.push({
				name: `wasys-wafex-${arch}`,
				boot: () => createKernel({ runtime, cpus: 1, initcpio, commands: { vpipe: vpipeCommand }, mounts: { "/mnt/bench": { "blob.bin": fsBlob() } } }),
				progs,
				gzBoot,
			});
			if (includeZygote) {
				const zygoteCmdline = "console=ttyS0 kw.aslr=0 wasys.zygote=1";
				const zygoteGzBoot = (onOutput, useGz) =>
					createKernel({ runtime, cpus: 1, cmdline: zygoteCmdline, initcpio: useGz ? new Uint8Array(gzInitcpio) : initcpio, onOutput, log: () => {} });
				candidates.push({
					name: `wasys-wafex-${arch}-zygote`,
					boot: () => createKernel({ runtime, cpus: 1, cmdline: zygoteCmdline, initcpio, commands: { vpipe: vpipeCommand }, mounts: { "/mnt/bench": { "blob.bin": fsBlob() } } }),
					progs,
					gzBoot: zygoteGzBoot,
				});
			}
		}
	} else {
		console.warn("bench: set WASYS_KERNEL_RUNTIME to a runtime module; skipping wasys candidates");
	}

	const kwemuWasm = await discoverUnkernelWasm();
	if (kwemuWasm) {
		if (!jsonOnly) console.log(`bench: kwemu unkernel.wasm: ${kwemuWasm}`);
		const binDir = binDirs.arm64;
		const progs = {};
		const mkMounts = async () => {
			const mounts = { "/mnt/bench": { "blob.bin": fsBlob() } };
			if (binDir) {
				const { mfs } = await makeBenchMount("arm64", binDir);
				mounts["/mnt/bins"] = mfs;
				progs.blobPath = "/mnt/bins/blob4m.bin";
				for (const name of ["cpu50m", "crc4m", "memcpy64m", "fsrw", "pipe4m"]) {
					progs[name] = { bin: `/mnt/bins/${name}`, args: name === "fsrw" ? ["/mnt/bins/blob4m.bin", "/mnt/bins/out4m.bin"] : [] };
				}
			}
			return mounts;
		};
		candidates.push({
			name: "unkernel-kwemu",
			boot: async () =>
				createKernel({ backend: "unkernel", cpus: 1, kernel: kwemuWasm, commands: { vpipe: vpipeCommand }, mounts: await mkMounts() }),
			progs,
		});
	} else {
		console.warn("bench: no local unkernel.wasm found (FEX-exp checkout or ~/.cache); skipping kwemu candidate");
	}

	if (!candidates.length) throw new Error("No benchmark candidates available");
	const scorecard = { date: new Date().toISOString(), node: process.version, cpus: os.cpus().length, wafexPersistentBlockCacheDir: BLOCK_CACHE_DIR ?? null, candidates: [] };
	for (const c of candidates) {
		if (!jsonOnly) console.log(`bench: running ${c.name} ...`);
		const score = await benchCandidate(c.name, c.boot, c.progs, c.gzBoot, guestTrials);
		scorecard.candidates.push(score);
		if (!jsonOnly) {
			for (const [k, v] of Object.entries(score)) if (k !== "name" && v !== null) console.log(`  ${k}: ${v}`);
		}
	}

	await fsp.writeFile(JSON_OUT, `${JSON.stringify(scorecard, null, 2)}\n`);
	if (!jsonOnly) {
		const e2e = ["name", "bootToInitReadyMs", "bootToReadyMs", "warmEchoAvgMs", "warmEchoCacheAvgMs", "wfxbcFileCount", "pipe4MiBMBs", "spawnPipe4MiBMBs", "vsockPipe4MiBMBs", "fsRead256KMBs", "fsWrite256KMBs", "cpuLoopMs"];
		const pure = ["name", "CPU50M_MS", "CRC4M_MS", "MEMCPY64M_MS", "MEMCPY64M_MBPS", "FSREAD4M_MBPS", "FSWRITE4M_MBPS", "PIPE4M_MBPS", "PIPE4M_NOFORK_MBPS"];
		console.log(`\nEnd-to-end scorecard (spawn/exec overhead included; see also ${JSON_OUT}):`);
		console.log(e2e.join("\t"));
		for (const s of scorecard.candidates) console.log(e2e.map((c) => s[c] ?? "-").join("\t"));
		console.log("\nPure in-guest scorecard (clock_gettime inside the guest, 0 ms spawn noise):");
		console.log(pure.join("\t"));
		for (const s of scorecard.candidates) console.log(pure.map((c) => s[c] ?? "-").join("\t"));
	} else {
		console.log(JSON.stringify(scorecard, null, 2));
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	main().catch((e) => {
		console.error(e);
		process.exitCode = 1;
	});
}
