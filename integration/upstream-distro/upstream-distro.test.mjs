// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  DT_NEEDED,
  DT_NULL,
  DT_RUNPATH,
  DT_SONAME,
  DT_STRSZ,
  DT_STRTAB,
  ELF_MACHINE_AARCH64,
  ELF_MACHINE_X86_64,
  PT_DYNAMIC,
  PT_INTERP,
  PT_LOAD,
  loadDefaultManifest,
  parseElf64,
  parseNewcCpio,
  verifyX8664Archive,
  writeReproducibleNewcCpio,
} from "./elf-and-cpio.mjs";
import { stageX8664Alpine } from "./stage-x86_64-alpine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = path.join(__dirname, "manifest.json");
const VERIFY_CLI = path.join(__dirname, "verify-x86_64-loader.mjs");

function makeElf64({
  machine = ELF_MACHINE_X86_64,
  type = 3,
  interp = null,
  needed = [],
  soname = null,
  runpath = null,
} = {}) {
  const strings = [""];
  const addStr = (s) => {
    const start = strings.join("\0").length + 1;
    strings.push(s);
    return BigInt(start);
  };

  const dynEntries = [];
  if (needed.length || soname || runpath) {
    for (const lib of needed) dynEntries.push([DT_NEEDED, addStr(lib)]);
    if (soname) dynEntries.push([DT_SONAME, addStr(soname)]);
    if (runpath) dynEntries.push([DT_RUNPATH, addStr(runpath)]);
  }
  const strtabBuf = Buffer.from(`${strings.join("\0")}\0`, "utf8");
  const interpBuf = interp ? Buffer.from(`${interp}\0`, "utf8") : null;

  const phCount = 1 + (interpBuf ? 1 : 0) + (dynEntries.length ? 1 : 0);
  const phOff = 64;
  const phSize = 56;
  const payloadOff = phOff + phCount * phSize;
  const parts = [];
  let cursor = payloadOff;

  let interpOff = 0;
  if (interpBuf) {
    interpOff = cursor;
    parts.push(interpBuf);
    cursor += interpBuf.length;
  }

  let dynOff = 0;
  let dynBuf = null;
  let strtabOff = 0;
  if (dynEntries.length) {
    strtabOff = cursor;
    parts.push(strtabBuf);
    cursor += strtabBuf.length;
    const pad = (8 - (cursor % 8)) % 8;
    if (pad) {
      parts.push(Buffer.alloc(pad));
      cursor += pad;
    }
    const allDyn = [
      [DT_STRTAB, BigInt(strtabOff)],
      [DT_STRSZ, BigInt(strtabBuf.length)],
      ...dynEntries,
      [DT_NULL, 0n],
    ];
    dynOff = cursor;
    dynBuf = Buffer.alloc(allDyn.length * 16);
    allDyn.forEach(([tag, val], idx) => {
      dynBuf.writeBigUInt64LE(tag, idx * 16);
      dynBuf.writeBigUInt64LE(val, idx * 16 + 8);
    });
    parts.push(dynBuf);
    cursor += dynBuf.length;
  }

  const out = Buffer.alloc(cursor);
  out.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  out.writeUInt16LE(type, 16);
  out.writeUInt16LE(machine, 18);
  out.writeUInt32LE(1, 20);
  out.writeBigUInt64LE(BigInt(phOff), 32);
  out.writeUInt16LE(64, 52);
  out.writeUInt16LE(phSize, 54);
  out.writeUInt16LE(phCount, 56);

  const writePh = (idx, pType, pFlags, pOff, pVaddr, pFilesz) => {
    const base = phOff + idx * phSize;
    out.writeUInt32LE(pType, base);
    out.writeUInt32LE(pFlags, base + 4);
    out.writeBigUInt64LE(BigInt(pOff), base + 8);
    out.writeBigUInt64LE(BigInt(pVaddr), base + 16);
    out.writeBigUInt64LE(BigInt(pVaddr), base + 24);
    out.writeBigUInt64LE(BigInt(pFilesz), base + 32);
    out.writeBigUInt64LE(BigInt(pFilesz), base + 40);
    out.writeBigUInt64LE(1n, base + 48);
  };

  let pIdx = 0;
  writePh(pIdx++, PT_LOAD, 5, 0, 0, cursor);
  if (interpBuf) writePh(pIdx++, PT_INTERP, 4, interpOff, interpOff, interpBuf.length);
  if (dynBuf) writePh(pIdx++, PT_DYNAMIC, 6, dynOff, dynOff, dynBuf.length);

  let writePos = payloadOff;
  for (const part of parts) {
    part.copy(out, writePos);
    writePos += part.length;
  }
  return out;
}

function makeRawNewcEntry(name, data, mode, { magic = "070701", nlink = 1, checksum = null } = {}) {
  const nameBuf = Buffer.from(`${name}\0`, "utf8");
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
  let sum = 0;
  if (checksum !== null) {
    sum = checksum;
  } else if (magic === "070702") {
    for (const byte of payload) sum = (sum + byte) >>> 0;
  }
  const header = Buffer.alloc(110);
  header.write(magic, 0, "ascii");
  const fields = [1, mode, 0, 0, nlink, 0, payload.length, 0, 0, 0, 0, nameBuf.length, sum];
  fields.forEach((v, i) => header.write((v >>> 0).toString(16).padStart(8, "0"), 6 + i * 8, "ascii"));
  const pad = (n) => Buffer.alloc((4 - (n % 4)) % 4);
  return Buffer.concat([header, nameBuf, pad(110 + nameBuf.length), payload, pad(payload.length)]);
}

function buildBaseEntries({ machine = ELF_MACHINE_X86_64, includeLibz = true, includeDynamicApp = true } = {}) {
  const entries = new Map();
  const dir = (name) => entries.set(name, { name, mode: 0o040755, nlink: 2, data: Buffer.alloc(0) });
  const file = (name, data, mode = 0o100755) => entries.set(name, { name, mode, nlink: 1, data: Buffer.from(data) });
  const link = (name, target) => entries.set(name, { name, mode: 0o120777, nlink: 1, data: Buffer.from(target, "utf8") });

  dir(".");
  dir("bin");
  dir("etc");
  dir("lib");
  dir("usr");
  dir("usr/bin");
  dir("usr/lib");

  file("etc/alpine-release", "3.21.3\n", 0o100644);
  file("bin/busybox", makeElf64({ machine }), 0o100755);
  link("bin/sh", "busybox");

  const muslLoader = makeElf64({ machine, soname: "libc.musl-x86_64.so.1" });
  file("lib/ld-musl-x86_64.so.1", muslLoader, 0o100755);
  link("lib/libc.musl-x86_64.so.1", "ld-musl-x86_64.so.1");

  if (includeLibz) {
    file("usr/lib/libz.so.1.3.1", makeElf64({ machine, soname: "libz.so.1" }), 0o100755);
    link("usr/lib/libz.so.1", "libz.so.1.3.1");
  }

  if (includeDynamicApp) {
    file(
      "usr/bin/python3",
      makeElf64({
        machine,
        interp: "/lib/ld-musl-x86_64.so.1",
        needed: ["libc.musl-x86_64.so.1", "libz.so.1"],
      }),
      0o100755,
    );
  }
  return entries;
}

test("manifest pins official pithings/unkernel and existing Alpine 3.21.3 inventory", () => {
  const manifest = loadDefaultManifest(MANIFEST_PATH);
  assert.equal(manifest.targetKernel.commit, "3aa13b15fb25da369d3ce861cd1b6f6ae491624d");
  assert.equal(manifest.targetKernel.abi, "kw_emu.h ABI 9");
  assert.equal(manifest.targetKernel.config, "CONFIG_WASM_X86=y");
  assert.equal(manifest.loaderPolicy.requiredElfMachine, 62);
  assert.equal(manifest.loaderPolicy.forbidArm64Substitution, true);
  assert.equal(manifest.loaderPolicy.forbidWafexOrFex, true);
  const pkgPath = path.resolve(__dirname, manifest.distro.packageInventoryRef);
  const pkgs = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  assert.ok(pkgs.some((p) => p.name === "zlib" && p.version === "1.3.1-r2"));
  assert.ok(pkgs.some((p) => p.name === "musl" && p.version === "1.2.5-r9"));
});

test("ELF64 parser reads PT_INTERP, DT_NEEDED, DT_SONAME, and DT_RUNPATH", () => {
  const buf = makeElf64({
    machine: ELF_MACHINE_X86_64,
    interp: "/lib/ld-musl-x86_64.so.1",
    needed: ["libc.musl-x86_64.so.1", "libz.so.1"],
    soname: "libtest.so.1",
    runpath: "$ORIGIN/../lib",
  });
  const info = parseElf64(buf, "/usr/bin/app");
  assert.equal(info.machine, 62);
  assert.equal(info.interp, "/lib/ld-musl-x86_64.so.1");
  assert.deepEqual(info.needed, ["libc.musl-x86_64.so.1", "libz.so.1"]);
  assert.equal(info.soname, "libtest.so.1");
  assert.equal(info.runpath, "$ORIGIN/../lib");
});

test("valid x86_64 Alpine archive (static + dynamic + libz + shebang) passes", () => {
  const entries = buildBaseEntries();
  entries.set("usr/bin/node", {
    name: "usr/bin/node",
    mode: 0o100755,
    nlink: 1,
    data: makeElf64({
      machine: ELF_MACHINE_X86_64,
      interp: "/lib/ld-musl-x86_64.so.1",
      needed: ["libc.musl-x86_64.so.1"],
    }),
  });
  entries.set("usr/bin/npm", {
    name: "usr/bin/npm",
    mode: 0o100755,
    nlink: 1,
    data: Buffer.from("#!/usr/bin/env node\nconsole.log('ok');\n", "utf8"),
  });

  const cpio = writeReproducibleNewcCpio(entries);
  const parsed = parseNewcCpio(gzipSync(cpio));
  const report = verifyX8664Archive(parsed, {
    requiredEntries: ["/bin/busybox", "/bin/sh", "/usr/bin/python3", "/usr/bin/node", "/usr/bin/npm"],
    expectedAlpineRelease: "3.21.3",
    requireLibz: true,
  });
  assert.equal(report.ok, true, report.errors.join("; "));
  assert.equal(report.alpineRelease, "3.21.3");
  assert.equal(report.libzPresent, true);
  assert.equal(report.libcPresent, true);
  assert.deepEqual(report.interpreters, ["/lib/ld-musl-x86_64.so.1"]);
  assert.equal(report.scriptCount, 1);
});

test("rejects silent arm64 substitution and arm64 loader", () => {
  const entries = buildBaseEntries();
  entries.set("usr/bin/stray-arm64", {
    name: "usr/bin/stray-arm64",
    mode: 0o100755,
    nlink: 1,
    data: makeElf64({ machine: ELF_MACHINE_AARCH64 }),
  });
  const report1 = verifyX8664Archive(parseNewcCpio(writeReproducibleNewcCpio(entries)));
  assert.equal(report1.ok, false);
  assert.ok(report1.errors.some((e) => e.includes("EM_AARCH64")));

  const entries2 = buildBaseEntries({ includeDynamicApp: false });
  entries2.set("lib/ld-musl-aarch64.so.1", {
    name: "lib/ld-musl-aarch64.so.1",
    mode: 0o100755,
    nlink: 1,
    data: makeElf64({ machine: ELF_MACHINE_X86_64 }),
  });
  const report2 = verifyX8664Archive(parseNewcCpio(writeReproducibleNewcCpio(entries2)));
  assert.equal(report2.ok, false);
  assert.ok(report2.rejectedEntries.some((r) => r.path === "lib/ld-musl-aarch64.so.1"));
});

test("rejects disallowed PT_INTERP and missing DT_NEEDED (libz.so.1)", () => {
  const entries = buildBaseEntries({ includeLibz: false });
  const reportMissing = verifyX8664Archive(parseNewcCpio(writeReproducibleNewcCpio(entries)));
  assert.equal(reportMissing.ok, false);
  assert.ok(reportMissing.missingNeeded.some((m) => m.needed === "libz.so.1"));

  const entries2 = buildBaseEntries();
  entries2.set("usr/bin/bad-interp", {
    name: "usr/bin/bad-interp",
    mode: 0o100755,
    nlink: 1,
    data: makeElf64({
      machine: ELF_MACHINE_X86_64,
      interp: "/lib/ld-linux-x86-64.so.2",
      needed: [],
    }),
  });
  const reportInterp = verifyX8664Archive(parseNewcCpio(writeReproducibleNewcCpio(entries2)));
  assert.equal(reportInterp.ok, false);
  assert.ok(reportInterp.errors.some((e) => e.includes("Disallowed PT_INTERP")));
});

test("rejects forbidden wafex, FEX, and FEXServer entries", () => {
  for (const badPath of ["usr/bin/wafex", "FEX", "FEXServer"]) {
    const entries = buildBaseEntries();
    entries.set(badPath, {
      name: badPath,
      mode: 0o100755,
      nlink: 1,
      data: makeElf64({ machine: ELF_MACHINE_X86_64 }),
    });
    const report = verifyX8664Archive(parseNewcCpio(writeReproducibleNewcCpio(entries)));
    assert.equal(report.ok, false, `${badPath} should be rejected`);
    assert.ok(report.rejectedEntries.some((r) => r.path === badPath));
  }
});

test("resolves DT_RUNPATH with $ORIGIN", () => {
  const entries = buildBaseEntries({ includeDynamicApp: false });
  entries.set("opt", { name: "opt", mode: 0o040755, nlink: 2, data: Buffer.alloc(0) });
  entries.set("opt/app", { name: "opt/app", mode: 0o040755, nlink: 2, data: Buffer.alloc(0) });
  entries.set("opt/app/bin", { name: "opt/app/bin", mode: 0o040755, nlink: 2, data: Buffer.alloc(0) });
  entries.set("opt/app/lib", { name: "opt/app/lib", mode: 0o040755, nlink: 2, data: Buffer.alloc(0) });
  entries.set("opt/app/lib/libcustom.so.1", {
    name: "opt/app/lib/libcustom.so.1",
    mode: 0o100755,
    nlink: 1,
    data: makeElf64({ machine: ELF_MACHINE_X86_64, soname: "libcustom.so.1" }),
  });
  entries.set("opt/app/bin/tool", {
    name: "opt/app/bin/tool",
    mode: 0o100755,
    nlink: 1,
    data: makeElf64({
      machine: ELF_MACHINE_X86_64,
      interp: "/lib/ld-musl-x86_64.so.1",
      needed: ["libcustom.so.1"],
      runpath: "$ORIGIN/../lib",
    }),
  });
  const report = verifyX8664Archive(parseNewcCpio(writeReproducibleNewcCpio(entries)), {
    requiredEntries: ["/bin/busybox", "/bin/sh", "/opt/app/bin/tool"],
  });
  assert.equal(report.ok, true, report.errors.join("; "));
});

test("rejects duplicate, bad-checksum, trailing-garbage, and cyclic-symlink newc archives", () => {
  const dup = Buffer.concat([
    makeRawNewcEntry(".", Buffer.alloc(0), 0o040755, { nlink: 2 }),
    makeRawNewcEntry("bin", Buffer.alloc(0), 0o040755, { nlink: 2 }),
    makeRawNewcEntry("bin/a", makeElf64(), 0o100755),
    makeRawNewcEntry("./bin/a", makeElf64(), 0o100755),
    makeRawNewcEntry("TRAILER!!!", Buffer.alloc(0), 0),
  ]);
  assert.throws(() => parseNewcCpio(dup), /Duplicate/);

  const badCrc = Buffer.concat([
    makeRawNewcEntry(".", Buffer.alloc(0), 0o040755, { magic: "070702", nlink: 2, checksum: 0 }),
    makeRawNewcEntry("a", Buffer.from("abc"), 0o100644, { magic: "070702", checksum: 1 }),
    makeRawNewcEntry("TRAILER!!!", Buffer.alloc(0), 0, { magic: "070702", checksum: 0 }),
  ]);
  assert.throws(() => parseNewcCpio(badCrc), /checksum/);

  const trailing = Buffer.concat([
    makeRawNewcEntry(".", Buffer.alloc(0), 0o040755, { nlink: 2 }),
    makeRawNewcEntry("TRAILER!!!", Buffer.alloc(0), 0),
    Buffer.from("extra"),
  ]);
  assert.throws(() => parseNewcCpio(trailing), /trailing/);

  const entries = buildBaseEntries({ includeDynamicApp: false });
  entries.set("bin/loop-a", { name: "bin/loop-a", mode: 0o120777, nlink: 1, data: Buffer.from("loop-b") });
  entries.set("bin/loop-b", { name: "bin/loop-b", mode: 0o120777, nlink: 1, data: Buffer.from("loop-a") });
  const loopReport = verifyX8664Archive(parseNewcCpio(writeReproducibleNewcCpio(entries)));
  assert.equal(loopReport.ok, false);
  assert.ok(loopReport.symlinkErrors.length >= 1);
});

test("stageX8664Alpine is deterministic, merges overlays, blocks arm64, and CLI exits accurately", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wasys-upstream-distro-"));
  try {
    const baseDir = path.join(tmp, "base");
    const overlayDir = path.join(tmp, "overlay");
    const badOverlayDir = path.join(tmp, "bad-overlay");
    for (const d of [
      path.join(baseDir, "bin"),
      path.join(baseDir, "etc"),
      path.join(baseDir, "lib"),
      path.join(baseDir, "usr/lib"),
      path.join(overlayDir, "usr/bin"),
      path.join(badOverlayDir, "usr/bin"),
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(path.join(baseDir, "etc/alpine-release"), "3.21.3\n");
    fs.writeFileSync(path.join(baseDir, "bin/busybox"), makeElf64({ machine: ELF_MACHINE_X86_64 }), { mode: 0o755 });
    fs.symlinkSync("busybox", path.join(baseDir, "bin/sh"));
    fs.writeFileSync(path.join(baseDir, "lib/ld-musl-x86_64.so.1"), makeElf64({ machine: ELF_MACHINE_X86_64 }), { mode: 0o755 });
    fs.symlinkSync("ld-musl-x86_64.so.1", path.join(baseDir, "lib/libc.musl-x86_64.so.1"));
    fs.writeFileSync(path.join(baseDir, "usr/lib/libz.so.1"), makeElf64({ machine: ELF_MACHINE_X86_64, soname: "libz.so.1" }), { mode: 0o755 });
    fs.writeFileSync(
      path.join(overlayDir, "usr/bin/python3"),
      makeElf64({
        machine: ELF_MACHINE_X86_64,
        interp: "/lib/ld-musl-x86_64.so.1",
        needed: ["libc.musl-x86_64.so.1", "libz.so.1"],
      }),
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(badOverlayDir, "usr/bin/oops"), makeElf64({ machine: ELF_MACHINE_AARCH64 }), { mode: 0o755 });

    const out1 = path.join(tmp, "out1.cpio");
    const out2 = path.join(tmp, "out2.cpio");
    const provPath = path.join(tmp, "out1.provenance.json");
    const prov1 = await stageX8664Alpine({
      baseRootfs: baseDir,
      overlays: [overlayDir],
      outputCpio: out1,
      outputProvenance: provPath,
      requiredEntries: ["/usr/bin/python3"],
      requireLibz: true,
    });
    const prov2 = await stageX8664Alpine({
      baseRootfs: baseDir,
      overlays: [overlayDir],
      outputCpio: out2,
      requiredEntries: ["/usr/bin/python3"],
      requireLibz: true,
    });
    assert.equal(prov1.output.sha256, prov2.output.sha256);
    assert.ok(prov1.alpinePackagesSha256);
    assert.deepEqual(fs.readFileSync(out1), fs.readFileSync(out2));

    const badOut = path.join(tmp, "bad.cpio");
    await assert.rejects(
      stageX8664Alpine({ baseRootfs: baseDir, overlays: [badOverlayDir], outputCpio: badOut }),
      /EM_AARCH64/,
    );
    assert.equal(fs.existsSync(badOut), false);

    const okRun = spawnSync(process.execPath, [VERIFY_CLI, out1, "--require", "/usr/bin/python3", "--require-libz"], {
      encoding: "utf8",
    });
    assert.equal(okRun.status, 0, okRun.stderr);
    const cliReport = JSON.parse(okRun.stdout);
    assert.equal(cliReport.ok, true);

    const failRun = spawnSync(process.execPath, [VERIFY_CLI, badOverlayDir], { encoding: "utf8" });
    assert.equal(failRun.status, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
