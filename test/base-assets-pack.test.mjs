// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspectCpio, stageBaseAssets } from "../scripts/base-assets.mjs";

const wasmStart = Buffer.from("0061736d0100000001040160000003020100070a01065f737461727400000a040102000b", "hex");
const wasmEmpty = Buffer.from("0061736d01000000", "hex");
function records(machine) {
  const elf = Buffer.alloc(20);
  elf.set([0x7f, 69, 76, 70, 2, 1]); elf.writeUInt16LE(machine, 18);
  return [
    ...[".", "bin", "usr", "usr/bin"].map(name => ({ name, mode: 0o040755 })),
    { name: "bin/busybox", data: Buffer.concat([elf, Buffer.from("TEST-ONLY")]) },
    { name: "usr/bin/wasys-agent", data: wasmEmpty },
    { name: "usr/bin/wasys-wasi", data: wasmEmpty },
    { name: "FEX", data: wasmStart },
    { name: "FEXServer", data: wasmStart },
  ];
}
function archive(entries, options = {}) {
  const parts = [];
  let offset = 0;
  function add({ name, data = Buffer.alloc(0), mode = 0o100755, nlink, checksum = 0, magic = "070701" }) {
    const n = Buffer.from(name + "\0");
    const fields = [name === "TRAILER!!!" ? 0 : 1, mode, 0, 0, nlink ?? ((mode & 0o170000) === 0o040000 ? 2 : 1),
      0, data.length, 0, 0, 0, 0, n.length, checksum];
    const header = Buffer.from(magic + fields.map(v => v.toString(16).padStart(8, "0")).join(""));
    for (const b of [header, n]) { parts.push(b); offset += b.length; }
    let pad = (4 - offset % 4) % 4;
    parts.push(Buffer.alloc(pad, options.badPaddingFor === name ? 1 : 0)); offset += pad;
    parts.push(data); offset += data.length;
    pad = (4 - offset % 4) % 4;
    parts.push(Buffer.alloc(pad)); offset += pad;
  }
  for (const entry of entries) add(entry);
  if (!options.noTrailer) add({ name: "TRAILER!!!", mode: 0, ...options.trailer });
  if (options.tail) parts.push(options.tail);
  return Buffer.concat(parts);
}
function fixture(machine) { return archive(records(machine)); }

test("rejects unsafe, malformed and non-executable release archives", () => {
  const check = (entries, options, pattern) => assert.throws(() => inspectCpio(archive(entries, options), "x86_64"), pattern);
  const extra = (name, data = Buffer.alloc(0), mode = 0o100644) => ({ name, data, mode });
  for (const name of ["/etc/passwd", "../escape", "bin/../escape", "bin//bad", "bin/./bad", "C:\\bad", "bin\\bad", "bin/\x01bad"]) {
    check([...records(62), extra(name)], {}, /Unsafe newc path/);
  }
  check([...records(62), extra("bin/extra"), extra("./bin/extra")], {}, /Duplicate newc entry/);
  check([...records(62), extra("./FEX")], {}, /Duplicate newc entry/);
  check([...records(62), extra("bin/link", Buffer.from("../outside"), 0o120777)], {}, /Unsafe newc path/);
  check([...records(62), extra("bin/link", Buffer.from("missing"), 0o120777)], {}, /Dangling/);
  check([...records(62), extra("bin/link", Buffer.from("link"), 0o120777)], {}, /Cyclic/);
  check([...records(62), extra("bin/link", Buffer.from("busybox"), 0o120777), extra("bin/link/child")], {}, /Invalid newc parent/);
  check([...records(62), extra("missing/child")], {}, /Invalid newc parent/);
  for (const name of ["FEX", "FEXServer"]) {
    const noExec = records(62); noExec.find(e => e.name === name).mode = 0o100644;
    check(noExec, {}, /Expected executable regular file/);
    const notRegular = records(62); Object.assign(notRegular.find(e => e.name === name), { mode: 0o120777, data: Buffer.from("bin/busybox") });
    check(notRegular, {}, /Expected executable regular file/);
    for (const data of [Buffer.from("not wasm"), Buffer.from("0061736d010000000100", "hex"), wasmEmpty]) {
      const invalid = records(62); invalid.find(e => e.name === name).data = data;
      check(invalid, {}, /Invalid Wasm|lacks _start/);
    }
  }
  check(records(62), { noTrailer: true }, /Incomplete/);
  check(records(62), { trailer: { mode: 0o100755 } }, /Invalid newc trailer/);
  check(records(62), { trailer: { data: Buffer.from([1]) } }, /Invalid newc trailer/);
  check(records(62), { tail: Buffer.from([0, 0, 1]) }, /trailing data/);
  check(records(62), { badPaddingFor: "usr" }, /Nonzero newc padding/);
  check([...records(62), { ...extra("bin/crc", Buffer.from([1])), magic: "070702", checksum: 2 }], {}, /Invalid newc checksum/);
  check([...records(62), { ...extra("bin/check"), checksum: 1 }], {}, /Invalid newc checksum/);
  const crc = { ...extra("bin/crc", Buffer.from([1, 2])), magic: "070702", checksum: 3 };
  assert.doesNotThrow(() => inspectCpio(archive([...records(62), crc]), "x86_64"));
  check([...records(62), { ...extra("bin/hard"), nlink: 2 }], {}, /Invalid newc structure/);
  const truncated = fixture(62).subarray(0, -5);
  assert.throws(() => inspectCpio(truncated, "x86_64"), /Truncated|Incomplete|Invalid newc name/);
  assert.equal(inspectCpio(Buffer.concat([fixture(62), Buffer.alloc(512)]), "x86_64").entries.FEX.bytes, wasmStart.length);
});

test("base package requires provenance and licenses and produces repeatable tarballs", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wasys-base-test-"));
  try {
    const x = fixture(62), a = fixture(183);
    assert.throws(() => inspectCpio(x, "arm64"), /does not match/);
    await fs.writeFile(path.join(dir, "x.cpio"), x);
    await fs.writeFile(path.join(dir, "a.cpio"), a);
    const licenses = path.join(dir, "licenses");
    await fs.mkdir(licenses);
    await fs.writeFile(path.join(licenses, "TEST.txt"), "Test fixture only; not a license.\n");
    const components = ["wafex", "fex", "busybox", "wasys-agent", "wasys-wasi"].map(id => ({
      id, source: `https://example.invalid/${id}`, revision: "TEST-ONLY",
      license: "LicenseRef-TestOnly", licenseFiles: ["TEST.txt"], ...(id === "busybox" ? { version: "TEST-ONLY" } : {}),
    }));
    const provenance = path.join(dir, "provenance.json");
    await fs.writeFile(provenance, JSON.stringify({ components }));
    const script = fileURLToPath(new URL("../scripts/pack-release.mjs", import.meta.url));
    const args = ["--base-only", "--base-x86_64", path.join(dir, "x.cpio"), "--base-arm64", path.join(dir, "a.cpio"),
      "--base-provenance", provenance, "--base-licenses", licenses];
    assert.throws(() => execFileSync(process.execPath, [script, "--base-only", "--out", path.join(dir, "missing")], { stdio: "pipe" }));
    for (const out of ["one", "two"]) execFileSync(process.execPath, [script, ...args, "--out", path.join(dir, out)], { stdio: "pipe" });
    const filename = "wasys-dev-base-assets-0.1.0.tgz";
    const one = await fs.readFile(path.join(dir, "one", filename));
    const two = await fs.readFile(path.join(dir, "two", filename));
    assert.equal(createHash("sha256").update(one).digest("hex"), createHash("sha256").update(two).digest("hex"));
    const install = path.join(dir, "install");
    await fs.mkdir(install);
    execFileSync("npm", ["install", "--prefix", install, "--offline", "--ignore-scripts", "--no-audit",
      "--no-fund", "--package-lock=false", "--userconfig=/dev/null", "--cache", path.join(dir, "cache"),
      path.join(dir, "one", filename)], { stdio: "pipe" });
    const resolve = createRequire(path.join(install, "package.json")).resolve;
    assert.deepEqual(await fs.readFile(resolve("@wasys-dev/base-assets/x86_64.cpio")), x);
    assert.deepEqual(await fs.readFile(resolve("@wasys-dev/base-assets/arm64.cpio")), a);
    const manifest = JSON.parse(await fs.readFile(resolve("@wasys-dev/base-assets/manifest.json"), "utf8"));
    assert.equal(manifest.assets.arm64.sha256, createHash("sha256").update(a).digest("hex"));
    assert.equal(manifest.assets.arm64.entries.FEX.sha256, createHash("sha256").update(wasmStart).digest("hex"));
    assert.equal(manifest.assets.arm64.entries.FEXServer.sha256, createHash("sha256").update(wasmStart).digest("hex"));
    components.push({ id: "glibc", source: "https://example.invalid/glibc", revision: "TEST-ONLY",
      version: "2.39-0ubuntu8.2", license: "LicenseRef-TestOnly", licenseFiles: ["TEST.txt"] });
    await fs.writeFile(provenance, JSON.stringify({ components }));
    const staged = path.join(dir, "staged"); await fs.mkdir(staged);
    await stageBaseAssets(staged, { x86_64: path.join(dir, "x.cpio"), arm64: path.join(dir, "a.cpio"), provenance, licenses });
    const withGlibc = JSON.parse(await fs.readFile(path.join(staged, "dist/manifest.json"), "utf8"));
    assert.equal(withGlibc.components.find(c => c.id === "glibc").version, "2.39-0ubuntu8.2");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
