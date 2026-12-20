import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildKernelOptionsFromCli, parseCliArgs } from "../src/cli.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("cli parity: --memory / --mem aliases, --cpus, --arch, --mount, --net, --snapshot, --backend", () => {
	const viaMem = parseCliArgs(["--mem", "768", "--cpus", "2", "--mount", "/a:/mnt/a", "--mount", "/b:/mnt/b:ro"]);
	assert.equal(viaMem.memoryMiB, 768);
	assert.equal(viaMem.cpus, 2);
	assert.deepEqual(viaMem.mounts, [
		{ host: "/a", guest: "/mnt/a", readOnly: false },
		{ host: "/b", guest: "/mnt/b", readOnly: true },
	]);

	const viaMemory = parseCliArgs([
		"--memory", "1024",
		"--arch", "arm64",
		"--distro", "alpine",
		"--net-mtu", "1400",
		"--net-wisp", "wss://example.invalid/wisp",
		"--snapshot",
		"--restore", "/tmp/snap.bin",
		"--backend", "unkernel",
		"--asset-base-url", "https://assets.example.invalid/",
		"--offline",
	]);
	assert.equal(viaMemory.memoryMiB, 1024);
	assert.equal(viaMemory.arch, "arm64");
	assert.equal(viaMemory.distro, "alpine");
	assert.equal(viaMemory.netMtu, 1400);
	assert.equal(viaMemory.netWisp, "wss://example.invalid/wisp");
	assert.equal(viaMemory.snapshot, true);
	assert.equal(viaMemory.restore, "/tmp/snap.bin");
	assert.equal(viaMemory.backend, "unkernel");
	assert.equal(viaMemory.assetBaseUrl, "https://assets.example.invalid/");
	assert.equal(viaMemory.offline, true);

	// Default distro/OCI arch stays undefined so runtime defaults to x86_64.
	const defaultOci = parseCliArgs(["--oci", "alpine:3.21"]);
	assert.equal(defaultOci.oci, "alpine:3.21");
	assert.equal(defaultOci.arch, undefined);

	const built = buildKernelOptionsFromCli(viaMemory);
	assert.equal(built.memoryMiB, 1024);
	assert.equal(built.arch, "arm64");
	assert.equal(built.backend, "unkernel");
});

test("cli parity: --help / -h and --version / -v outputs", () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string };
	const cli = path.join(REPO_ROOT, "dist", "cli.js");

	const helpOut = execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
	for (const flag of ["--backend", "--arch", "--memory, --mem", "--cpus", "--mount", "--net-mtu", "--snapshot", "--restore", "--help", "--version"]) {
		assert.ok(helpOut.includes(flag), `missing ${flag} in --help output`);
	}

	const verOut = execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8" });
	assert.equal(verOut.trim(), `wasys ${pkg.version}`);

	const shortVerOut = execFileSync(process.execPath, [cli, "-v"], { encoding: "utf8" });
	assert.equal(shortVerOut.trim(), `wasys ${pkg.version}`);
});

test("cli parity: wasys/src/cli.ts covers every real unkernel/js/cli.ts flag", () => {
	const unkernelCli = path.resolve(REPO_ROOT, "..", "unkernel", "js", "cli.ts");
	if (!fs.existsSync(unkernelCli)) return; // optional sibling checkout
	const extractFlags = (p: string) => {
		const txt = fs.readFileSync(p, "utf8");
		// Match quoted/case flags only (ignore prose comments like `--smp`).
		return new Set([...txt.matchAll(/["'](--[a-z][a-z0-9-]+)["']/g)].map((m) => m[1]));
	};
	const wasysFlags = extractFlags(path.join(REPO_ROOT, "src", "cli.ts"));
	const unkFlags = extractFlags(unkernelCli);
	const missing = [...unkFlags].filter((f) => !wasysFlags.has(f)).sort();
	assert.deepEqual(missing, [], `wasys CLI missing unkernel flags: ${missing.join(", ")}`);
});


test("Node reads installed asset file URLs supplied as strings", async () => {
	const { loadBytes } = await import("../src/node.ts");
	const file = new URL("../package.json", import.meta.url);
	assert.deepEqual(await loadBytes(file.href), new Uint8Array(fs.readFileSync(file)));
});
