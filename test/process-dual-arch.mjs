// SPDX-License-Identifier: MIT
// Build and boot independent copies of the base archives. Run with Node 22+.
// Pass --base-dir= and --runtime= or set WASYS_PROCESS_BASE_DIR and WASYS_KERNEL_RUNTIME.
// Select --arch=x86_64|arm64 and --case=all|process|signal|sigsuspend.
// --prepare-only keeps the generated archives without booting a kernel.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const option = name => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const base = option("base-dir") ?? process.env.WASYS_PROCESS_BASE_DIR;
const runtimePath = option("runtime") ?? process.env.WASYS_KERNEL_RUNTIME;
assert.ok(base, "provide --base-dir= or WASYS_PROCESS_BASE_DIR");
if (!process.argv.includes("--prepare-only")) assert.ok(runtimePath, "provide --runtime= or WASYS_KERNEL_RUNTIME");
const archArg = process.argv.find(a => a.startsWith("--arch="))?.slice(7);
const mode = process.argv.find(a => a.startsWith("--case="))?.slice(7) ?? "all";
const signalArg = process.argv.find(a => a.startsWith("--signal="))?.slice(9);
const ptyArg = process.argv.find(a => a.startsWith("--pty="))?.slice(6);
const timeout = Number(option("timeout-ms") ?? process.env.WASYS_PROCESS_TIMEOUT_MS ?? 120000);
assert.ok(Number.isFinite(timeout) && timeout > 0, "timeout must be positive");
const diagnose = process.argv.includes("--diagnose");
const sigsuspend = process.argv.includes("--sigsuspend");
const arches = archArg ? [archArg] : ["x86_64", "arm64"];
assert.ok(arches.every(a => ["x86_64", "arm64"].includes(a)), "invalid architecture");
assert.ok(["all", "process", "signal", "sigsuspend"].includes(mode), "invalid case");
assert.ok(!ptyArg || ["pipe", "pty"].includes(ptyArg), "invalid pty mode");
assert.ok(!signalArg || ["10", "9", "15"].includes(signalArg), "invalid signal");

function run(cmd, args, options = {}) {
	const result = spawnSync(cmd, args, { ...options, maxBuffer: 16 << 20 });
	if (result.error || result.status !== 0) throw new Error(`${cmd}: ${result.error ?? result.stderr?.toString() ?? result.status}`);
	return result.stdout;
}

function bounded(promise, label, ms = timeout) {
	let timer;
	return Promise.race([promise, new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
	})]).finally(() => clearTimeout(timer));
}

const work = await fs.mkdtemp(path.join(os.tmpdir(), "wasys-process-"));
console.log(`work: ${work}`);
const archives = new Map();
for (const arch of arches) {
	const dir = path.join(work, arch);
	await fs.mkdir(path.join(dir, "bin"), { recursive: true });
	const cc = arch === "arm64" ? "aarch64-linux-gnu-gcc" : "x86_64-linux-gnu-gcc";
	const elf = path.join(dir, "bin/process-pipe-reap");
	run(cc, ["-static", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", path.join(here, "fixtures/process-pipe-reap.c"), "-o", elf]);
	run(cc, ["-static", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", path.join(here, "fixtures/sigsuspend-repro.c"), "-o", path.join(dir, "bin/sigsuspend-repro")]);
	const overlay = run("cpio", ["-o", "--format=newc", "--owner=0:0", "--quiet"], {
		cwd: dir, input: "bin/process-pipe-reap\nbin/sigsuspend-repro\n",
	});
	const archive = path.join(dir, "initramfs.cpio");
	await fs.copyFile(path.join(base, `${arch}.cpio`), archive);
	await fs.appendFile(archive, overlay);
	archives.set(arch, archive);
	console.log(`${arch}: ${run("file", [elf]).toString().trim()}`);
}
if (process.argv.includes("--prepare-only")) process.exit(0);

const { createKernel } = await import("../src/node.ts");
const runtime = await import(pathToFileURL(path.resolve(runtimePath)).href);
let failed = false;
for (const [arch, archive] of archives) {
	let vm, log = "";
	try {
		vm = await bounded(createKernel({ runtime, cpus: 1, initcpio: new Uint8Array(await fs.readFile(archive)),
			onOutput: b => { log = (log + new TextDecoder().decode(b)).slice(-16384); },
		}), `${arch} boot`);
		if (mode === "process" || mode === "all") {
			console.log(`${arch}: starting process regression`);
			const result = await bounded(vm.exec("/bin/process-pipe-reap"), `${arch} process`);
			assert.equal(result.code, 0, JSON.stringify(result));
			assert.match(result.stdout, /32 exec\/pipe and signal\/reap cycles passed/);
			console.log(`${arch}: process PASS ${result.stdout.trim()}`);
			// BusyBox uses vfork before exec in a new PID namespace. AArch64
			// glibc supplies the current stack pointer explicitly to clone.
			const isolated = await bounded(vm.exec("/bin/unshare", [
				"--pid", "--mount", "--uts", "--ipc", "--fork",
				"/bin/chroot", "/", "/bin/sh", "-c", "echo pid=$$",
			]), `${arch} namespace`);
			assert.equal(isolated.code, 0, JSON.stringify(isolated));
			assert.equal(isolated.stderr, "");
			assert.equal(isolated.stdout, "pid=1\n");
			console.log(`${arch}: unshare, vfork and chroot PASS`);
		}
		if (mode === "sigsuspend" || mode === "all") {
			const result = await bounded(vm.exec("/bin/sigsuspend-repro"), `${arch} sigsuspend`);
			console.log(`${arch}: sigsuspend`, result);
			assert.equal(result.code, 0, JSON.stringify(result));
		}
		if (mode === "all" || mode === "signal") {
			for (const pty of [false, true]) for (const [signal, expected] of [[10, 42], [9, 137], [15, 143]]) {
				if (ptyArg && ptyArg !== (pty ? "pty" : "pipe") || signalArg && signalArg !== String(signal)) continue;
				console.log(`${arch}: starting ${pty ? "pty" : "pipe"} signal ${signal}`);
				const proc = await bounded(vm.spawn("/bin/process-pipe-reap", [sigsuspend ? "--sigsuspend" : "--wait"], { pty }), `${arch} spawn`);
				let output = "", ready;
				const readiness = new Promise(resolve => { ready = resolve; });
				const onData = b => { output += new TextDecoder().decode(b); if (/READY \d+\r?\n/.test(output)) ready(); };
				const unsubscribe = pty ? proc.onData(onData) : proc.onStdout(onData);
				try {
					await bounded(readiness, `${arch} ready`);
					proc.kill(signal);
					let code;
					try {
						code = await bounded(proc.exited, `${arch} ${pty ? "pty" : "pipe"} signal ${signal} exit`,
							Number(process.env.WASYS_PROCESS_EXIT_TIMEOUT_MS ?? timeout));
					} catch (error) {
						if (diagnose) {
							const pid = /READY (\d+)/.exec(output)?.[1];
							if (pid) {
								const status = await bounded(vm.exec("/bin/process-pipe-reap", ["--inspect", pid]), "inspect", 15000);
								console.error(`guest pid ${pid}:`, status);
								const sent = await bounded(vm.exec("/bin/process-pipe-reap", ["--send", pid, String(signal)]), "guest kill", 15000);
								console.error("guest kill:", sent);
								console.error("exit after guest kill:", await bounded(proc.exited, "guest exit", 15000));
							}
						}
						throw error;
					}
					assert.equal(code, expected, `guest output: ${JSON.stringify(output)}`);
					console.log(`${arch}: ${pty ? "pty" : "pipe"} signal ${signal} -> ${expected} PASS`);
				} finally { unsubscribe(); }
			}
		}
	} catch (error) {
		failed = true;
		console.error(`${arch}: FAIL`, error, `\nboot log tail:\n${log}`);
	} finally {
		if (vm) await bounded(vm.stop(), `${arch} stop`, 15000).catch(error => { failed = true; console.error(error); });
	}
}
if (failed) process.exitCode = 1;
