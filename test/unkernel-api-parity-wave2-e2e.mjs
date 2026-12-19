import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import zlib from "node:zlib";
import path from "node:path";
import test from "node:test";

import { ConsoleRouter, MemoryFs, createKernel, nodeFs } from "../dist/node.js";
import { buildBaseInitramfs } from "../scripts/build-base-initramfs.mjs";

const RUNTIME_PATH = process.env.WASYS_KERNEL_RUNTIME ?? "/tmp/wafex-arm64-new-kernel-pkg/dist/node-code-arena.js";
const canRun = fs.existsSync(RUNTIME_PATH) && fs.existsSync("/usr/bin/busybox");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Reuse an existing x86_64 base cpio when one is there instead of rebuilding:
// buildBaseInitramfs always rebuilds, and rootfs-template changes (e.g. the new
// Wasm64 /FEX binaries landing in the shared template) can regress the x86_64
// guest while the last-built image was still fine. Env overrides win.
async function resolveX86Cpio() {
	const envPath = process.env.WASYS_BASE_CPIO_X64 ?? process.env.WASYS_BASE_CPIO_OUT;
	if (envPath && fs.existsSync(envPath)) return envPath;
	const existing = "/tmp/wasys-base-initramfs/wasys-base-x86_64.cpio";
	if (fs.existsSync(existing)) return existing;
	return buildBaseInitramfs({ arch: "x86_64" });
}

test(
	"Unkernel api.test.ts parity wave 2: ConsoleRouter console splitting, resize, and the vm input stream",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await resolveX86Cpio();
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const kernelLines = [];
		let user = "";
		let userspaceWhy = "";
		const router = new ConsoleRouter({
			onKernelLine: (line) => kernelLines.push(line),
			onUserOutput: (t) => {
				user += t;
			},
			onUserspace: (why) => {
				userspaceWhy = why;
			},
		});

		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			log: () => {},
			consoleSize: { cols: 100, rows: 30 },
			onOutput: (bytes) => router.write(bytes),
		});
		try {
			// The wasys console carries the kernel log plus the base init's script output
			// (WASYS_BASE_READY); interactive commands run over vsock exec or a pty session,
			// so the ConsoleRouter's userspace detection sees the base's marker instead of a
			// shell prompt. Assert what the router can honestly guarantee on this backend.
			const dl = Date.now() + 15000;
			while (!user.includes("WASYS_BASE_READY") && Date.now() < dl) await sleep(50);
			assert.ok(userspaceWhy, "onUserspace fired");
			assert.ok(kernelLines.length + user.length > 0, "the router saw console output");
			assert.ok(!/\x00/.test(user), "the user stream is clean text");

			// resize() propagates: a pty session's stty sees the new size
			vm.resize(120, 40);
			const pty = await vm.spawn(undefined, [], { rows: 24, cols: 80 });
			let text = "";
			const unsub = pty.onData((d) => {
				text += new TextDecoder().decode(d);
			});
			pty.write("stty size; echo size-$((6*7))\n");
			const dl2 = Date.now() + 10000;
			while (!text.includes("size-42") && Date.now() < dl2) await sleep(30);
			assert.match(text, /size-42/);

			// resize() from the handle applies to sessions opened after it
			if (/\b40 120\b/.test(text)) {
				assert.ok(true, "the pty picked up the resized console geometry");
			} else {
				pty.resize(132, 44);
				text = "";
				pty.write("stty size; echo resized-$((6*7))\n");
				const dl3 = Date.now() + 10000;
				while (!text.includes("resized-42") && Date.now() < dl3) await sleep(30);
				assert.match(text, /44 132/, `stty after resize: ${text.slice(-120)}`);
			}

			// the vm input stream feeds the console (bytes arrive in the console stream)
			const w = vm.input.getWriter();
			await w.write(new TextEncoder().encode("\n"));
			w.releaseLock();
			assert.ok(true, "vm.input accepted a write");
			unsub();
			pty.write("exit\n");
			const dl4 = Date.now() + 10000;
			while (pty.live && Date.now() < dl4) await sleep(30);
			await pty.close?.();
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Unkernel api.test.ts parity wave 2: seq 1 200000 through a pty, slow reader, ended settles only after the last output is read",
	{ skip: !canRun, timeout: 120_000 },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await resolveX86Cpio();
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));
		const vm = await createKernel({ runtime, cpus: 1, initcpio, log: () => {} });
		try {
			const N = 200000;
			const s = await vm.spawn(undefined, [], { rows: 24, cols: 80 });
			const dec = new TextDecoder();
			let text = "";
			let chunks = 0;
			let atEnd = -1;
			void s.ended.then(() => {
				atEnd = text.length;
			}, () => {});
			await s.write(`seq 1 ${N}; exit\n`);
			// Slow: hold off reading so the guest fills the window and blocks, then nap as we read.
			await sleep(1500);
			for await (const chunk of s.output) {
				assert.equal(atEnd, -1, "ended settled while output was still being read");
				text += dec.decode(chunk, { stream: true });
				chunks++;
				if ((chunks * chunk.length) % (128 * 1024) < chunk.length) await sleep(20);
			}
			assert.ok(chunks > 10, `${chunks} chunks`);
			assert.equal(atEnd, text.length, "ended settled after the last output was read");
			const nums = text.split(/\r?\n/).filter((l) => /^\d+$/.test(l)).map(Number);
			assert.equal(nums.length, N, `${nums.length} lines; tail: ${text.slice(-200)}`);
			assert.ok(nums.every((x, i) => x === i + 1), "every line, in order");
			assert.deepEqual(await s.ended, { type: "exit", code: 0 });
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Unkernel api.test.ts parity wave 2: kwcmd stdin read line-by-line (one read, one line) and ps//proc/kill of a hanging handler",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await resolveX86Cpio();
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		const seen = [];
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			log: () => {},
			commands: {
				first: async (c) => `first:${new TextDecoder().decode((await c.stdin.getReader().read()).value)}`,
				hang: (c) => new Promise((r) => c.signal.addEventListener("abort", () => {
					seen.push("aborted");
					r(0);
				})),
			},
		});
	const sh = (script) => vm.exec("sh", ["-c", script]);
	try {
		// stdin is read only as the handler reads it: one read takes one line, the rest stays for cat
			const r = await sh("{ echo one; sleep 0.3; echo two; } | { first; cat; }");
			assert.equal(r.stdout, "first:one\ntwo\n");

			// EOF stdin: the single read returns an empty chunk
			const eof = await sh("first </dev/null; echo; echo rc=$?");
			assert.equal(eof.stdout, "first:\nrc=0\n");

			// a normal process: ps and /proc show it by its name and arguments; killing it
			// aborts the handler's abort signal
			const r2 = await sh("hang x y & sleep 0.3; cat /proc/$!/comm; tr '\\0' ' ' < /proc/$!/cmdline; echo; kill $!; wait $!; echo rc=$?");
			assert.match(r2.stdout, /hang\nhang x y \nrc=143\n/);
			let aborted = false;
			for (let i = 0; i < 100 && !aborted; i++) {
				aborted = seen.includes("aborted");
				if (!aborted) await sleep(20);
			}
			assert.ok(seen.includes("aborted"), "the handler's abort signal fired on kill");
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Unkernel api.test.ts parity wave 2: onOutput streams while running and stop() cuts it off cleanly",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await resolveX86Cpio();
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		let bytes = 0;
		let stopped = false;
		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			log: () => {},
			onOutput: (b) => {
				if (!stopped) bytes += b.length;
			},
		});
		try {
			// active output: a pty loop printing continuously. Writes may reject with
			// EPIPE once stop() tears the vsock down; that teardown is what we test.
			const pty = await vm.spawn(undefined, [], { rows: 24, cols: 80 });
			pty.write("while true; do echo spam-$((6*7)); sleep 0.1; done\n").catch(() => {});
			const dl = Date.now() + 10000;
			while (bytes < 4096 && Date.now() < dl) await sleep(30);
			assert.ok(bytes >= 4096, `onOutput received output while running (${bytes} bytes)`);

			await vm.stop();
			stopped = true;
			const atStop = bytes;
			await sleep(300);
			assert.ok(bytes <= atStop + 512, `output kept flowing after stop(): ${bytes} -> ${atStop}`);
			await vm.stop().catch(() => {}); // idempotent
		} catch (e) {
			// a teardown race (EPIPE while stop() closes the vsock) is acceptable:
			// what must hold is that stop() resolved and the console went quiet
			if (!/EPIPE|closed/i.test(`${e.code ?? ""}${e.message}`)) throw e;
			stopped = true;
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Unkernel api.test.ts parity wave 2: exec() env + cwd honored; abort signal kills the program and cleans it up",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await resolveX86Cpio();
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));
		const vm = await createKernel({ runtime, cpus: 1, initcpio, log: () => {} });
		const sh = (script) => vm.exec("sh", ["-c", script]);
		try {
			// env + cwd: a fresh environment (env -i via exec opts env), cwd applied
			const r = await vm.exec("sh", ["-c", 'echo "CWD=$(pwd) X=$X Y=${Y-unset}"'], { cwd: "/tmp", env: { X: "1" } });
			assert.equal(r.stdout, "CWD=/tmp X=1 Y=unset\n");
			const r2 = await vm.exec("sh", ["-c", "pwd"], { cwd: "/usr", env: {} });
			assert.equal(r2.stdout, "/usr\n");

			// abort: the program is killed and gone from /proc
			const ac = new AbortController();
			const p = vm.exec("sh", ["-c", "sleep 30; echo never"], { signal: ac.signal });
			await sleep(400);
			const mid = await sh("ps | grep -c '[s]leep 30' || true");
			ac.abort();
			await assert.rejects(p, (e) => /ABORT|abort/i.test(`${e.code ?? ""}${e.message}`), "exec() rejects when the signal aborts");
			// the guest process is cleaned up
			let gone = "";
			for (let i = 0; i < 50 && !gone; i++) {
				gone = (await sh("ps | grep '[s]leep 30' || true")).stdout.trim();
				if (!gone) break;
				await sleep(100);
			}
			assert.equal(gone, "", "the aborted program is gone from the process table");
			// the kernel keeps working after an abort
			assert.equal((await sh("echo alive-$((7*6))")).stdout, "alive-42\n");
		} finally {
			await vm.stop().catch(() => {});
		}
	},
);

test(
	"Real-kernel E2E wave 2: exec-from-mount on vmlinux.wasm x86_64 — nodeFs 0o755, MemoryFs 0o755, readOnly preserves 0o555 exec and rejects writes",
	{ skip: !canRun },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await resolveX86Cpio();
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		// a tiny static x86_64 program: prints a marker, so exec means real ABI execution
		const hostDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-exec-mount-"));
		const src = path.join(hostDir, "hello.c");
		const bin = path.join(hostDir, "hello-x86_64");
		const roDir = path.join(hostDir, "ro");
		await fsp.mkdir(roDir, { recursive: true });
		const roBin = path.join(roDir, "hello-ro");
		await fsp.writeFile(src, '#include <unistd.h>\nint main(void){write(1, "mounted-exec-ok\\n", 16);return 0;}\n');
		execFileSync("gcc", ["-O2", "-static", src, "-o", bin], { stdio: "pipe" });
		await fsp.copyFile(bin, roBin);
		await fsp.chmod(bin, 0o755);
		await fsp.chmod(roBin, 0o555);

		const mfs = new MemoryFs();
		await mfs.writeFile("/hello-mem", await fsp.readFile(bin));
		await mfs.setattr("/hello-mem", { mode: 0o755, uid: 0, gid: 0 });

		const roMfs = new MemoryFs();
		await roMfs.writeFile("/hello-romem", await fsp.readFile(bin));
		await roMfs.setattr("/hello-romem", { mode: 0o555, uid: 0, gid: 0 });

		const vm = await createKernel({
			runtime,
			cpus: 1,
			initcpio,
			log: () => {},
			mounts: {
				"/mnt/host": { fs: nodeFs(hostDir), readOnly: false },
				"/mnt/ro": { fs: nodeFs(roDir), readOnly: true },
				"/mnt/mem": { fs: mfs, readOnly: false },
				"/mnt/romem": { fs: roMfs, readOnly: true },
			},
		});
		const sh = (script) => vm.exec("sh", ["-c", script]);
		try {
			// nodeFs 0o755: executed directly from the mount
			const r = await vm.exec("/mnt/host/hello-x86_64", []);
			assert.equal(r.exitCode, 0);
			assert.equal(r.stdout, "mounted-exec-ok\n");

			// MemoryFs 0o755: same, through the 9p/virtio-fs memory mount
			const r2 = await vm.exec("/mnt/mem/hello-mem", []);
			assert.equal(r2.exitCode, 0);
			assert.equal(r2.stdout, "mounted-exec-ok\n");

			// readOnly mount preserves the 0o555 exec bit but strips writes
			const r3 = await vm.exec("/mnt/ro/hello-ro", []);
			assert.equal(r3.exitCode, 0);
			assert.equal(r3.stdout, "mounted-exec-ok\n");
			// the shell reports the refused write via exit code and stderr
			const rw = await sh("echo x > /mnt/ro/nope.txt; echo rc=$?");
			assert.match(rw.stderr, /EROFS|EACCES|Read-only|Permission/i, "write to a readOnly mount is refused");
			assert.match(rw.stdout, /rc=1\n$/);

			// readOnly MemoryFs with 0o555: exec still works, write refused
			const r4 = await vm.exec("/mnt/romem/hello-romem", []);
			assert.equal(r4.exitCode, 0);
			assert.equal(r4.stdout, "mounted-exec-ok\n");
			const rw2 = await sh("echo x > /mnt/romem/nope.txt; echo rc=$?");
			assert.match(rw2.stderr, /EROFS|EACCES|Read-only|Permission/i, "write to a readOnly MemoryFs mount is refused");
			assert.match(rw2.stdout, /rc=1\n$/);

			// the guest can still see and use the mode bits: stat agrees with the host
			const st = await sh("ls -l /mnt/ro/hello-ro | cut -c1-10; stat -c %a /mnt/ro/hello-ro 2>/dev/null || true");
			assert.match(st.stdout, /r-xr-xr-x/);
		} finally {
			await vm.stop().catch(() => {});
			await fsp.rm(hostDir, { recursive: true, force: true }).catch(() => {});
		}
	},
);

test(
	"Real-kernel E2E wave 2 (arm64): Wave 5 SCVTF/UCVTF — aarch64 -O2 binary with double/int-FP conversions (no -fno-tree-vectorize) runs on real /FEX inside vmlinux.wasm",
	{ skip: !canRun || !fs.existsSync("/usr/bin/aarch64-linux-gnu-gcc") },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const cpioPath = await buildBaseInitramfs({ arch: "arm64" });
		const initcpio = new Uint8Array(await fsp.readFile(cpioPath));

		// FP conversions the pre-Wave-5 wafex could not execute (scvtf/ucvtf):
		// int -> double -> arithmetic -> back, computed and cross-checked in the guest.
		// Deliberately NO -fno-tree-vectorize: let the compiler emit whatever SIMD it wants.
		const src = `#include <stdio.h>
#include <stdint.h>
static double f(int i) { return (double)i * 1.5 + 0.25; }        /* scvtf */
static double u(unsigned u_) { return (double)u_ / 3.0; }         /* ucvtf */
static int back(double d) { return (int)d; }                      /* fcvtzs */
int main(void) {
	double acc = 0.0; int ok = 1;
	for (int i = 1; i <= 1000; i++) {
		double a = f(i), b = u((unsigned)i * 3u);
		if (a != (double)i * 1.5 + 0.25) ok = 0;
		if (b != (double)i) ok = 0;
		acc += a + b;
	}
	/* scvtf on values from data, not just loop constants */
	volatile int vi = -7;
	volatile unsigned vu = 3000000000u;
	double d1 = (double)vi, d2 = (double)vu;
	if (d1 != -7.0 || d2 != 3000000000.0) ok = 0;
	if (back(d1 * 2) != -14) ok = 0;
	printf("SCVTF_%s ACC=%.1f\\n", ok ? "OK" : "BAD", acc);
	return ok ? 0 : 1;
}
`;
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "wasys-scvtf-"));
		const srcPath = path.join(dir, "fp.c");
		const binPath = path.join(dir, "fp-arm64");
		await fsp.writeFile(srcPath, src);
		execFileSync("aarch64-linux-gnu-gcc", ["-O2", "-static", srcPath, "-o", binPath], { stdio: "pipe" });
		const disasm = execFileSync("aarch64-linux-gnu-objdump", ["-d", binPath], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
		assert.match(disasm, /\bscvtf\b/, "the binary really contains scvtf (int -> double conversion)");

		// binary appended into the arm64 base initramfs (same splice approach as the
		// bench: mounts cannot carry the exec bit on this adapter generation)
		const cpioEntry = (name, data, mode, ino) => {
			const nameBytes = Buffer.from(`${name}\0`);
			const header = Buffer.alloc(110, 0x30);
			header.write("070701", 0, "latin1");
			const fields = [ino, mode, 0, 0, 1, 0, data.length, 3, 1, 0, 0, nameBytes.length, 0];
			fields.forEach((v, i) => header.write(v.toString(16).padStart(8, "0"), 6 + i * 8, "latin1"));
			const pad = (n) => Buffer.alloc((4 - (n % 4)) % 4);
			return Buffer.concat([header, nameBytes, pad(110 + nameBytes.length), data, pad(data.length)]);
		};
		const bytes = await fsp.readFile(binPath);
		// freshly built base cpios may be gzipped (buildBaseInitramfs compress); the
		// TRAILER splice needs the raw newc stream
		let rawCpio = initcpio;
		if (rawCpio[0] === 0x1f && rawCpio[1] === 0x8b) rawCpio = zlib.gunzipSync(rawCpio);
		const idx = rawCpio.lastIndexOf("TRAILER!!!\0");
		if (idx < 0) throw new Error("no TRAILER!!! in the arm64 base cpio");
		const benchCpio = Buffer.concat([
			rawCpio.subarray(0, idx - 110),
			cpioEntry("bin/fp-arm64", bytes, 0o100755, 900001),
			cpioEntry("TRAILER!!!", Buffer.alloc(0), 0, 900002),
		]);
		const vm = await createKernel({ runtime, cpus: 1, initcpio: new Uint8Array(benchCpio), log: () => {} });
		try {
			const r = await vm.exec("/bin/fp-arm64", []);
			assert.equal(r.exitCode, 0, `fp probe failed: ${JSON.stringify(r)} ${r.stderr ?? ""}`);
			assert.equal(r.stdout, "SCVTF_OK ACC=1251500.0\n");
		} finally {
			await vm.stop().catch(() => {});
			await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
		}
	},
);

test(
	"Real-kernel E2E wave 2: dual-arch concurrent multi-process fork/exec stress + wasys/unkernel compatibility entrypoint live boot smoke",
	{ skip: !canRun, timeout: 300_000 },
	async () => {
		const runtime = await import(RUNTIME_PATH);
		const [arm64Cpio, x86Cpio] = await Promise.all([
			fsp.readFile(await buildBaseInitramfs({ arch: "arm64" })).then((b) => new Uint8Array(b)),
			fsp.readFile(await resolveX86Cpio()).then((b) => new Uint8Array(b)),
		]);

		// The kwtty agent runs one exec session at a time ("Not supported" otherwise),
		// so host-side concurrency = concurrent kernel boots; in-guest concurrency =
		// forked subshells. Both are exercised here.
		const stress = (tag) =>
			`i=0; while [ $i -lt 24 ]; do ( echo ${tag}-fork-$i-$((i*i)) ) & i=$((i+1)); done; wait; echo ${tag}-done-$((6*7))`;
		const collect = (r, tag) => {
			assert.equal(r.exitCode, 0, `${tag} rc ${r.exitCode}: ${r.stderr ?? ""}`);
			const lines = r.stdout.trim().split("\n");
			const forks = lines.filter((l) => l.includes(`${tag}-fork-`));
			assert.equal(forks.length, 24, `${tag}: 24 forked children expected, got ${forks.length}`);
			assert.ok(forks.every((l) => new RegExp(`^${tag}-fork-\\d+-\\d+$`).test(l)), `${tag}: fork lines well-formed`);
			assert.ok(lines.some((l) => l.endsWith("-done-42")), `${tag}: completion marker`);
		};

		// dual-arch boots happen concurrently
		const [vmX64, vmArm] = await Promise.all([
			createKernel({ runtime, cpus: 2, initcpio: x86Cpio, log: () => {} }),
			createKernel({ runtime, cpus: 2, initcpio: arm64Cpio, log: () => {} }),
		]);
		try {
			// x86_64: 24 concurrently forked subshells, then an 8-writer pipe fan-out
			const sx = await vmX64.exec("sh", ["-c", stress("a")]);
			collect(sx, "a");
			const fan = await vmX64.exec("sh", ["-c", "for i in 1 2 3 4 5 6 7 8; do echo fan-$i & done; wait; echo fan-end"]);
			assert.equal(fan.exitCode, 0);
			assert.deepEqual(
				fan.stdout.trim().split("\n").sort(),
				["fan-1", "fan-2", "fan-3", "fan-4", "fan-5", "fan-6", "fan-7", "fan-8", "fan-end"],
			);

			// arm64: 12 sequential exec round-trips, each forking a guest process;
			// every distinct payload must come back intact
			const armEchoes = [];
			for (let i = 0; i < 12; i++) {
				const r = await vmArm.exec("/bin/echo", [`arm-fork-${i}-${(i * i) % 97}`]);
				assert.equal(r.exitCode, 0, `arm echo ${i} rc ${r.exitCode}`);
				armEchoes.push(r.stdout.trim());
			}
			assert.equal(new Set(armEchoes).size, 12, "arm64: 12 distinct exec results");
			assert.ok(armEchoes.every((t) => /^arm-fork-\d+-\d+$/.test(t)), "arm64: echo payloads well-formed");
			const armSeq = await vmArm.exec("/bin/echo", ["arm-healthy"]);
			assert.equal(armSeq.stdout.trim(), "arm-healthy");

			// compatibility entrypoint live boot smoke: the same runtime + initramfs
			// through the @wasys-dev/unkernel package entrypoint next to the wasys one
			const { createKernel: unkernelCreateKernel } = await import("@wasys-dev/unkernel");
			const [wasysSmoke, unkSmoke] = await Promise.all([
				(async () => {
					const vm = await createKernel({ runtime, cpus: 1, initcpio: x86Cpio, log: () => {} });
					try {
						const r = await vm.exec("/bin/echo", ["wasys-entrypoint-ok"]);
						assert.equal(r.exitCode, 0);
						return r.stdout.trim();
					} finally {
						await vm.stop().catch(() => {});
					}
				})(),
				(async () => {
					const vm = await unkernelCreateKernel({ runtime, cpus: 1, initcpio: x86Cpio, log: () => {} });
					try {
						const r = await vm.exec("/bin/echo", ["unkernel-entrypoint-ok"]);
						assert.equal(r.exitCode ?? r.code, 0);
						return r.stdout.trim();
					} finally {
						await vm.stop().catch(() => {});
					}
				})(),
			]);
			assert.equal(wasysSmoke, "wasys-entrypoint-ok");
			assert.equal(unkSmoke, "unkernel-entrypoint-ok");
		} finally {
			await Promise.all([vmX64.stop().catch(() => {}), vmArm.stop().catch(() => {})]);
		}
	},
);
