#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [installDir, cpio, ...extra] = process.argv.slice(2);
if (!installDir || extra.length) {
  console.error("Usage: verify-installed.mjs INSTALL_DIR [INITCPIO]");
  process.exit(2);
}
const expected = {
  wasys: "0.1.0", "@wasys-dev/core": "0.1.0", "@wasys-dev/unkernel": "0.3.0",
  "@wasys-dev/bytes": "0.1.0", "@wasys-dev/kernel": "0.1.0",
  "@wasys-dev/kernel-assets": "0.1.0", "@wasys-dev/base-assets": "0.1.0",
};
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
function bounded(promise, ms, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  })]).finally(() => clearTimeout(timer));
}

async function main() {
  const modules = await realpath(path.resolve(installDir, "node_modules"));
  const resolve = createRequire(path.resolve(installDir, "package.json")).resolve;
  const packages = cpio ? ["@wasys-dev/kernel-assets"] : Object.keys(expected);
  for (const name of packages) {
    const root = path.join(modules, name);
    assert.equal(await realpath(root), root, `Package must be installed locally: ${name}`);
    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    assert.equal(pkg.name, name);
    assert.equal(pkg.version, expected[name], `Unexpected version: ${name}`);
    console.log("package", name, pkg.version);
  }
  async function asset(spec, manifestSpec, select) {
    const manifest = JSON.parse(await readFile(resolve(manifestSpec), "utf8"));
    const bytes = await readFile(resolve(spec));
    const entry = select(manifest);
    assert.ok(entry && /^[a-f0-9]{64}$/.test(entry.sha256), `Missing hash: ${spec}`);
    assert.equal(sha(bytes), entry.sha256, `SHA256 mismatch: ${spec}`);
    if (entry.bytes !== undefined) assert.equal(bytes.length, entry.bytes);
    console.log("SHA256", spec, entry.sha256);
  }
  await asset("@wasys-dev/kernel-assets/dist/vmlinux.wasm", "@wasys-dev/kernel-assets/manifest.json", m => m.assets["wasys-kernel"]);
  if (!cpio) {
    for (const arch of ["x86_64", "arm64"]) {
      await asset(`@wasys-dev/base-assets/${arch}.cpio`, "@wasys-dev/base-assets/manifest.json", m => m.assets[arch]);
    }
  }
  if (!cpio) {
    const cli = path.join(modules, "wasys/dist/cli.js");
    for (const [arch, command, status, stdout, stderr] of [
      ["x86_64", ["uname", "-m"], 0, "x86_64\n", ""],
      ["arm64", ["uname", "-m"], 0, "aarch64\n", ""],
      ["arm64", ["echo", "a;false", "$HOME"], 0, "a;false $HOME\n", ""],
      ["x86_64", ["sh", "-c", "echo problem >&2; exit 27"], 27, "", "problem\n"],
    ]) {
      const result = spawnSync(process.execPath, [cli, "--offline", "--arch", arch, "--", ...command], {
        cwd: path.resolve(installDir), encoding: "utf8", timeout: 60_000,
        env: { PATH: process.env.PATH, HOME: path.resolve(installDir) },
      });
      if (result.error) throw result.error;
      assert.equal(result.status, status, result.stderr);
      assert.equal(result.stdout, stdout);
      assert.equal(result.stderr, stderr);
      console.log("CLI", arch, command[0], status);
    }
  }
  const load = spec => import(pathToFileURL(resolve(spec)).href);
  const { createKernel } = await load("wasys/node");
  const runtime = cpio ? await load("@wasys-dev/kernel/code-arena") : undefined;
  const initcpio = cpio ? new Uint8Array(await readFile(cpio)) : undefined;
  for (const arch of cpio ? [undefined] : ["x86_64", "arm64"]) {
    let consoleText = "";
    const decoder = new TextDecoder();
    const options = cpio ? { runtime, initcpio, cpus: 1, memoryMiB: 512 } : { arch };
    const vm = await bounded(createKernel({
      ...options,
      onOutput(bytes) {
        consoleText = (consoleText + decoder.decode(bytes, { stream: true })).slice(-2_000_000);
      },
    }), 120_000, "createKernel");
    try {
      const cases = [
        ["/bin/echo", ["wasys-release-ok"], 0, "wasys-release-ok\n"],
        ["/bin/uname", ["-m"], 0, arch === "arm64" ? "aarch64\n" : arch === "x86_64" ? "x86_64\n" : null],
        ["/bin/sh", ["-c", "printf abc | tr a-z A-Z"], 0, "ABC"],
        // Use the shell applet in a pipeline to cover register reuse across
        // stack and GOT accesses. An absolute /bin/ls follows another path.
        ...(!cpio ? [["/bin/sh", ["-c", "ls /bin | grep ^busybox$"], 0, "busybox\n"]] : []),
        ["/bin/sh", ["-c", "exit 27"], 27, ""],
        ["/bin/false", [], 1, ""],
      ];
      for (const [file, args, code, stdout] of cases) {
        const result = await bounded(vm.exec(file, args, { signal: AbortSignal.timeout(25_000) }), 30_000, file);
        assert.equal(result.code, code, `${file}: ${result.stderr}`);
        assert.equal(result.exitCode, code);
        assert.equal(result.signal, null);
        assert.equal(result.stderr, "", `${file}: unexpected stderr`);
        if (stdout === null) assert.ok(["x86_64\n", "aarch64\n"].includes(result.stdout), "Unexpected uname");
        else assert.equal(result.stdout, stdout);
        console.log(arch ?? "custom", file, JSON.stringify(result));
      }
      if (!cpio) assert.ok(consoleText.includes("WASYS_BASE_READY"), "Missing base ready marker");
      assert.equal(await bounded(vm.sync({ timeout: 5_000 }), 10_000, "sync"), true);
    } finally {
      const stopped = await bounded(vm.stop(), 20_000, "stop");
      const exited = await bounded(vm.exited, 20_000, "exited");
      assert.deepEqual(stopped, exited);
      assert.equal(exited.code, 0);
      assert.equal(exited.kind, "stopped");
      console.log(arch ?? "custom", "stop", JSON.stringify(stopped));
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
