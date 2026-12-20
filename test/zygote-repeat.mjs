// SPDX-License-Identifier: MIT
// Opt-in INPROC regression. Use a Linux x86_64 host with glibc, gcc and cpio.
// node test/zygote-repeat.mjs /path/to/fresh/install
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

assert.ok(process.argv[2], "provide an installation directory");
const resolve = createRequire(path.resolve(process.argv[2], "package.json")).resolve;
const { createKernel } = await import(pathToFileURL(resolve("wasys/node")).href);
const base = await fs.readFile(resolve("@wasys-dev/base-assets/x86_64.cpio"));
const source = fileURLToPath(new URL("./fixtures/zygote-exec.c", import.meta.url));
const work = await fs.mkdtemp(path.join(os.tmpdir(), "wasys-zygote-"));
const cc = "x86_64-linux-gnu-gcc";
let vm;
try {
	const paths = ["lib64", "lib/x86_64-linux-gnu"];
	for (const dir of paths) await fs.mkdir(path.join(work, dir), { recursive: true });
	for (const file of ["lib64/ld-linux-x86-64.so.2", "lib/x86_64-linux-gnu/libc.so.6"]) {
		const origin = execFileSync(cc, ["-print-file-name=" + path.basename(file)], { encoding: "utf8" }).trim();
		assert.ok(path.isAbsolute(origin));
		await fs.copyFile(origin, path.join(work, file));
		paths.push(file);
	}
	for (const name of ["static-a", "static-b", "dynamic"]) {
		const flags = name === "dynamic" ? ["-fPIE", "-pie"] : ["-static", "-no-pie"];
		const file = "bin/" + name;
		await fs.mkdir(path.join(work, "bin"), { recursive: true });
		execFileSync(cc, ["-Wall", "-Wextra", "-Werror", "-O2", ...flags, `-DIMAGE="${name}"`, source, "-o", path.join(work, file)]);
		paths.push(file);
	}
	const overlay = execFileSync("cpio", ["-o", "--format=newc", "--owner=0:0", "--quiet"], {
		cwd: work, input: paths.join("\n") + "\n", maxBuffer: 16 << 20,
	});
	vm = await createKernel({
		arch: "x86_64", cpus: 1, initcpio: Buffer.concat([base, overlay]),
		cmdline: "console=ttyS0 wasys.zygote=1 wasys.zygote_prof=1",
	});
	let pid, requests = 0, retained = 0;
	async function run(image, arg, expected = 0) {
		const result = await vm.exec("/bin/" + image, arg ? [arg] : [], { signal: AbortSignal.timeout(15000) });
		requests++;
		assert.equal(result.code, expected, JSON.stringify({ requests, image, arg, result }));
		const [first, second] = result.stdout.trim().split("\n");
		pid ??= Number(first.split(" ")[0]);
		assert.ok(pid > 1);
		assert.equal(first, pid + " " + image, "same server must run the selected ELF");
		const reuse = /\[zygote-prof\] retain=(\d)/.exec(result.stderr);
		assert.ok(reuse, "missing INPROC profile, possible fallback");
		if (image === "dynamic") assert.equal(reuse[1], "0");
		retained += Number(reuse[1]);
		return second;
	}
	const starts = new Set();
	for (let n = 0; n < 105; n++) starts.add(await run("static-a", "brk"));
	assert.equal(starts.size, 1);
	assert.match([...starts][0], /^0x[0-9a-f]+$/);
	assert.equal(retained, 104);
	for (let n = 0; n < 105; n++) await run("dynamic", "19", 19);
	for (let n = 0; n < 36; n++) {
		await run("static-a", "7", 7);
		await run("static-b", "42", 42);
		await run("dynamic", "19", 19);
	}
	await run("static-a", "handler");
	await run("static-a", "ignore");
	await run("static-a", "term", 143);
	await run("static-b", "kill", 137);
	await run("dynamic", "255", 255);
	console.log({ pid, requests, retained });
} finally {
	try {
		if (vm) {
			const stop = await vm.stop();
			assert.equal(stop.code, 0);
			assert.deepEqual(stop, await vm.exited);
			console.log(stop);
		}
	} finally {
		await fs.rm(work, { force: true, recursive: true });
	}
}
