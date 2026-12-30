// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  DEFAULT_REQUIRED_LIBZ_SYMBOLS,
  DT_HASH,
  DT_NEEDED,
  DT_NULL,
  DT_RUNPATH,
  DT_SONAME,
  DT_STRSZ,
  DT_STRTAB,
  DT_SYMENT,
  DT_SYMTAB,
  ELF64_SYM_SIZE,
  ELF_MACHINE_AARCH64,
  ELF_MACHINE_X86_64,
  PT_DYNAMIC,
  PT_INTERP,
  PT_LOAD,
  SHT_DYNSYM,
  SHT_STRTAB,
  STB_GLOBAL,
  loadDefaultManifest,
  parseElf64,
  parseElf64Exports,
  parseNewcCpio,
  verifyX8664Archive,
  writeReproducibleNewcCpio,
} from "./elf-and-cpio.mjs";
import { stageX8664Alpine } from "./stage-x86_64-alpine.mjs";
import { extractTarLayerInto, parsePaxRecords } from "./oci-and-tar.mjs";
import { evaluatePythonZlibRuns } from "./python-zlib-probe/check-python-zlib-oracle.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = path.join(__dirname, "manifest.json");
const VERIFY_CLI = path.join(__dirname, "verify-x86_64-loader.mjs");

const sha256Digest = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function makeElf64({
  machine = ELF_MACHINE_X86_64,
  type = 3,
  interp = null,
  needed = [],
  soname = null,
  runpath = null,
  exports = [],
  undefSymbols = [],
  emitSectionHeaders = true,
} = {}) {
  const strings = [""];
  const addStr = (s) => {
    const start = Buffer.byteLength(strings.join("\0"), "utf8") + 1;
    strings.push(s);
    return BigInt(start);
  };

  const dynEntries = [];
  if (needed.length || soname || runpath || exports.length || undefSymbols.length) {
    for (const lib of needed) dynEntries.push([DT_NEEDED, addStr(lib)]);
    if (soname) dynEntries.push([DT_SONAME, addStr(soname)]);
    if (runpath) dynEntries.push([DT_RUNPATH, addStr(runpath)]);
  }

  const syms = [];
  if (exports.length || undefSymbols.length) {
    syms.push({ stName: 0, stInfo: 0, stShndx: 0 }); // STN_UNDEF
    for (const name of exports) {
      syms.push({ stName: Number(addStr(name)), stInfo: (STB_GLOBAL << 4) | 2, stShndx: 1 });
    }
    for (const name of undefSymbols) {
      syms.push({ stName: Number(addStr(name)), stInfo: (STB_GLOBAL << 4) | 2, stShndx: 0 });
    }
  }

  const strtabBuf = Buffer.from(`${strings.join("\0")}\0`, "utf8");
  const interpBuf = interp ? Buffer.from(`${interp}\0`, "utf8") : null;
  const hasDyn = dynEntries.length > 0 || syms.length > 0;

  const phCount = 1 + (interpBuf ? 1 : 0) + (hasDyn ? 1 : 0);
  const phOff = 64;
  const phSize = 56;
  const payloadOff = phOff + phCount * phSize;
  const parts = [];
  let cursor = payloadOff;

  const align8 = () => {
    const pad = (8 - (cursor % 8)) % 8;
    if (pad) {
      parts.push(Buffer.alloc(pad));
      cursor += pad;
    }
  };

  let interpOff = 0;
  if (interpBuf) {
    interpOff = cursor;
    parts.push(interpBuf);
    cursor += interpBuf.length;
  }

  let strtabOff = 0;
  let symOff = 0;
  let symBuf = null;
  let hashOff = 0;
  let hashBuf = null;
  let dynOff = 0;
  let dynBuf = null;

  if (hasDyn) {
    strtabOff = cursor;
    parts.push(strtabBuf);
    cursor += strtabBuf.length;

    if (syms.length) {
      align8();
      symOff = cursor;
      symBuf = Buffer.alloc(syms.length * ELF64_SYM_SIZE);
      syms.forEach((sym, idx) => {
        const base = idx * ELF64_SYM_SIZE;
        symBuf.writeUInt32LE(sym.stName, base);
        symBuf[base + 4] = sym.stInfo;
        symBuf.writeUInt16LE(sym.stShndx, base + 6);
      });
      parts.push(symBuf);
      cursor += symBuf.length;

      align8();
      hashOff = cursor;
      hashBuf = Buffer.alloc((2 + 1 + syms.length) * 4);
      hashBuf.writeUInt32LE(1, 0); // nbucket
      hashBuf.writeUInt32LE(syms.length, 4); // nchain == symbol count
      parts.push(hashBuf);
      cursor += hashBuf.length;
    }

    align8();
    const allDyn = [
      [DT_STRTAB, BigInt(strtabOff)],
      [DT_STRSZ, BigInt(strtabBuf.length)],
      ...(symBuf
        ? [
            [DT_SYMTAB, BigInt(symOff)],
            [DT_SYMENT, BigInt(ELF64_SYM_SIZE)],
            [DT_HASH, BigInt(hashOff)],
          ]
        : []),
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

  let shOff = 0;
  let shCount = 0;
  if (emitSectionHeaders && symBuf) {
    align8();
    shOff = cursor;
    shCount = 3;
    const shBuf = Buffer.alloc(shCount * 64);
    // [1] SHT_STRTAB
    shBuf.writeUInt32LE(SHT_STRTAB, 64 + 4);
    shBuf.writeBigUInt64LE(BigInt(strtabOff), 64 + 24);
    shBuf.writeBigUInt64LE(BigInt(strtabBuf.length), 64 + 32);
    // [2] SHT_DYNSYM
    shBuf.writeUInt32LE(SHT_DYNSYM, 128 + 4);
    shBuf.writeBigUInt64LE(BigInt(symOff), 128 + 24);
    shBuf.writeBigUInt64LE(BigInt(symBuf.length), 128 + 32);
    shBuf.writeUInt32LE(1, 128 + 40); // sh_link -> [1]
    shBuf.writeBigUInt64LE(BigInt(ELF64_SYM_SIZE), 128 + 56);
    parts.push(shBuf);
    cursor += shBuf.length;
  }

  const out = Buffer.alloc(cursor);
  out.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  out.writeUInt16LE(type, 16);
  out.writeUInt16LE(machine, 18);
  out.writeUInt32LE(1, 20);
  out.writeBigUInt64LE(BigInt(phOff), 32);
  out.writeBigUInt64LE(BigInt(shOff), 40);
  out.writeUInt16LE(64, 52);
  out.writeUInt16LE(phSize, 54);
  out.writeUInt16LE(phCount, 56);
  out.writeUInt16LE(shCount ? 64 : 0, 58);
  out.writeUInt16LE(shCount, 60);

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

function makeTarHeader(name, size, { typeFlag = "0", mode = 0o644, linkName = "" } = {}) {
  const hdr = Buffer.alloc(512, 0);
  hdr.write(name, 0, 100, "utf8");
  hdr.write(`${mode.toString(8).padStart(7, "0")}\0`, 100, 8, "ascii");
  hdr.write("0000000\0", 108, 8, "ascii");
  hdr.write("0000000\0", 116, 8, "ascii");
  hdr.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  hdr.write("00000000000\0", 136, 12, "ascii");
  hdr.fill(0x20, 148, 156);
  hdr.write(typeFlag, 156, 1, "ascii");
  if (linkName) hdr.write(linkName, 157, 100, "utf8");
  hdr.write("ustar\0", 257, 6, "ascii");
  hdr.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of hdr) sum += byte;
  hdr.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return hdr;
}

function makeTar(records) {
  const chunks = [];
  for (const rec of records) {
    const data = Buffer.isBuffer(rec.data) ? rec.data : Buffer.from(rec.data ?? "");
    const typeFlag = rec.typeFlag ?? "0";
    const size = typeFlag === "0" || typeFlag === "x" || typeFlag === "L" || typeFlag === "K" ? data.length : 0;
    chunks.push(makeTarHeader(rec.name, size, { typeFlag, mode: rec.mode ?? (typeFlag === "5" ? 0o755 : 0o644), linkName: rec.linkName ?? "" }));
    if (size > 0) {
      chunks.push(data);
      const pad = (512 - (size % 512)) % 512;
      if (pad) chunks.push(Buffer.alloc(pad));
    }
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

function buildOciLayoutFiles({ architecture = "amd64", osName = "linux", layers = [], indexManifests = null, corruptLayerDigest = false } = {}) {
  const blobs = new Map();
  const putBlob = (buf) => {
    const digest = sha256Digest(buf);
    blobs.set(digest.slice(7), buf);
    return { digest, size: buf.length };
  };

  const layerDescs = layers.map((layerBuf) => {
    const { digest, size } = putBlob(layerBuf);
    if (corruptLayerDigest) {
      const tampered = Buffer.from(layerBuf);
      tampered[0] ^= 0xff;
      blobs.set(digest.slice(7), tampered);
    }
    return {
      mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
      digest,
      size,
    };
  });

  const cfgBuf = Buffer.from(JSON.stringify({ architecture, os: osName }), "utf8");
  const cfg = putBlob(cfgBuf);

  const manifestBuf = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: cfg.digest, size: cfg.size },
      layers: layerDescs,
    }),
    "utf8",
  );
  const manifest = putBlob(manifestBuf);

  const index = {
    schemaVersion: 2,
    manifests: indexManifests ?? [
      {
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        digest: manifest.digest,
        size: manifest.size,
        platform: { os: osName, architecture },
      },
    ],
  };

  return {
    "oci-layout": Buffer.from(JSON.stringify({ imageLayoutVersion: "1.0.0" }), "utf8"),
    "index.json": Buffer.from(JSON.stringify(index), "utf8"),
    blobs,
    manifestDigest: manifest.digest,
    configDigest: cfg.digest,
    layerDigests: layerDescs.map((l) => l.digest),
  };
}

function writeOciLayoutDir(dir, layout) {
  fs.mkdirSync(path.join(dir, "blobs/sha256"), { recursive: true });
  fs.writeFileSync(path.join(dir, "oci-layout"), layout["oci-layout"]);
  fs.writeFileSync(path.join(dir, "index.json"), layout["index.json"]);
  for (const [hex, buf] of layout.blobs) {
    fs.writeFileSync(path.join(dir, "blobs/sha256", hex), buf);
  }
}

function packOciLayoutTar(layout) {
  const records = [
    { name: "oci-layout", data: layout["oci-layout"], mode: 0o644 },
    { name: "index.json", data: layout["index.json"], mode: 0o644 },
    { name: "blobs", typeFlag: "5", mode: 0o755 },
    { name: "blobs/sha256", typeFlag: "5", mode: 0o755 },
  ];
  for (const [hex, buf] of layout.blobs) {
    records.push({ name: `blobs/sha256/${hex}`, data: buf, mode: 0o644 });
  }
  return gzipSync(makeTar(records));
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
    file(
      "usr/lib/libz.so.1.3.1",
      makeElf64({ machine, soname: "libz.so.1", exports: DEFAULT_REQUIRED_LIBZ_SYMBOLS }),
      0o100755,
    );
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
  entries.set("etc/mtab", { name: "etc/mtab", mode: 0o120777, nlink: 1, data: Buffer.from("/proc/mounts") });
  const mtabOk = verifyX8664Archive(parseNewcCpio(writeReproducibleNewcCpio(entries)));
  assert.equal(mtabOk.ok, true, mtabOk.errors.join("; "));
  assert.deepEqual(mtabOk.virtualSymlinks, [{ path: "/etc/mtab", target: "/proc/mounts" }]);

  entries.set("etc/broken", { name: "etc/broken", mode: 0o120777, nlink: 1, data: Buffer.from("/etc/nope") });
  const brokenReport = verifyX8664Archive(parseNewcCpio(writeReproducibleNewcCpio(entries)));
  assert.equal(brokenReport.ok, false);
  assert.ok(brokenReport.symlinkErrors.some((s) => s.path === "etc/broken"));

  entries.delete("etc/broken");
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
    fs.writeFileSync(
      path.join(baseDir, "usr/lib/libz.so.1"),
      makeElf64({ machine: ELF_MACHINE_X86_64, soname: "libz.so.1", exports: DEFAULT_REQUIRED_LIBZ_SYMBOLS }),
      { mode: 0o755 },
    );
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

test("ELF64 dynsym verification checks libz checksum exports via SHT_DYNSYM and DT_HASH fallback", () => {
  const fullLibz = makeElf64({ soname: "libz.so.1", exports: DEFAULT_REQUIRED_LIBZ_SYMBOLS });
  const parsedSht = parseElf64Exports(fullLibz, "/usr/lib/libz.so.1");
  assert.equal(parsedSht.source, "sht_dynsym");
  for (const sym of DEFAULT_REQUIRED_LIBZ_SYMBOLS) {
    assert.equal(parsedSht.exports.has(sym), true);
  }

  const strippedLibz = makeElf64({
    soname: "libz.so.1",
    exports: DEFAULT_REQUIRED_LIBZ_SYMBOLS,
    emitSectionHeaders: false,
  });
  const parsedHash = parseElf64Exports(strippedLibz, "/usr/lib/libz.so.1");
  assert.equal(parsedHash.source, "dt_hash");
  for (const sym of DEFAULT_REQUIRED_LIBZ_SYMBOLS) {
    assert.equal(parsedHash.exports.has(sym), true);
  }

  const entries = buildBaseEntries({ includeLibz: false, includeDynamicApp: false });
  entries.set("usr/lib/libz.so.1", {
    name: "usr/lib/libz.so.1",
    mode: 0o100755,
    nlink: 1,
    data: makeElf64({
      soname: "libz.so.1",
      exports: ["crc32", "adler32", "crc32_z"],
      undefSymbols: ["adler32_z"],
    }),
  });
  const report = verifyX8664Archive(parseNewcCpio(writeReproducibleNewcCpio(entries)), {
    requireLibz: true,
    expectedAlpineRelease: "3.21.3",
  });
  assert.equal(report.ok, false);
  assert.deepEqual(report.libz.missingSymbols, ["adler32_z"]);
  assert.equal(report.libz.soname, "libz.so.1");
  assert.equal(report.libz.sha256?.length, 64);
});

test("OCI layout dir and tar.gz archive stage amd64 layers with whiteouts and reject arm64", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wasys-oci-test-"));
  try {
    const layer1 = gzipSync(
      makeTar([
        { name: "etc/alpine-release", data: "3.21.3\n", mode: 0o644 },
        { name: "etc/remove-me", data: "old\n", mode: 0o644 },
        { name: "etc/opaque-dir/stale.txt", data: "stale\n", mode: 0o644 },
        { name: "bin/busybox", data: makeElf64({ machine: ELF_MACHINE_X86_64 }), mode: 0o755 },
        { name: "bin/sh", typeFlag: "1", linkName: "bin/busybox", mode: 0o755 },
        { name: "lib/ld-musl-x86_64.so.1", data: makeElf64({ machine: ELF_MACHINE_X86_64 }), mode: 0o755 },
        { name: "lib/libc.musl-x86_64.so.1", typeFlag: "2", linkName: "ld-musl-x86_64.so.1" },
      ]),
    );
    const layer2 = gzipSync(
      makeTar([
        { name: "etc/.wh.remove-me", data: "", mode: 0o644 },
        { name: "etc/opaque-dir/.wh..wh..opq", data: "", mode: 0o644 },
        { name: "etc/opaque-dir/fresh.txt", data: "fresh\n", mode: 0o644 },
        {
          name: "usr/lib/libz.so.1.3.1",
          data: makeElf64({ machine: ELF_MACHINE_X86_64, soname: "libz.so.1", exports: DEFAULT_REQUIRED_LIBZ_SYMBOLS }),
          mode: 0o755,
        },
        { name: "usr/lib/libz.so.1", typeFlag: "2", linkName: "libz.so.1.3.1" },
        {
          name: "usr/bin/python3",
          data: makeElf64({
            machine: ELF_MACHINE_X86_64,
            interp: "/lib/ld-musl-x86_64.so.1",
            needed: ["libc.musl-x86_64.so.1", "libz.so.1"],
          }),
          mode: 0o755,
        },
      ]),
    );

    const amd64Layout = buildOciLayoutFiles({ architecture: "amd64", osName: "linux", layers: [layer1, layer2] });
    const ociDir = path.join(tmp, "oci-amd64");
    writeOciLayoutDir(ociDir, amd64Layout);
    const ociTarPath = path.join(tmp, "oci-amd64.tar.gz");
    fs.writeFileSync(ociTarPath, packOciLayoutTar(amd64Layout));

    const outDirCpio = path.join(tmp, "from-dir.cpio");
    const outTarCpio = path.join(tmp, "from-tar.cpio");
    const provDir = await stageX8664Alpine({
      baseRootfs: ociDir,
      outputCpio: outDirCpio,
      requiredEntries: ["/usr/bin/python3"],
      requireLibz: true,
      requireOci: true,
    });
    const provTar = await stageX8664Alpine({
      baseRootfs: ociTarPath,
      outputCpio: outTarCpio,
      requiredEntries: ["/usr/bin/python3"],
      requireLibz: true,
      requireOci: true,
    });
    assert.equal(provDir.output.sha256, provTar.output.sha256);
    assert.equal(provDir.baseRootfs.ociProvenance.architecture, "amd64");
    assert.equal(provDir.baseRootfs.ociProvenance.totalWhiteoutsApplied, 2);
    assert.equal(provDir.libz.soname, "libz.so.1");
    assert.deepEqual(provDir.libz.verifiedSymbols, DEFAULT_REQUIRED_LIBZ_SYMBOLS);

    const parsed = parseNewcCpio(fs.readFileSync(outDirCpio));
    assert.equal(parsed.entries.has("etc/remove-me"), false);
    assert.equal(parsed.entries.has("etc/opaque-dir/stale.txt"), false);
    assert.equal(parsed.entries.has("etc/opaque-dir/fresh.txt"), true);

    // Reject arm64 OCI config outright even when index.json claims amd64.
    const arm64CfgLayout = buildOciLayoutFiles({ architecture: "arm64", osName: "linux", layers: [layer1] });
    const arm64Dir = path.join(tmp, "oci-arm64");
    writeOciLayoutDir(
      arm64Dir,
      buildOciLayoutFiles({
        architecture: "arm64",
        osName: "linux",
        layers: [layer1],
        indexManifests: [
          {
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            digest: arm64CfgLayout.manifestDigest,
            size: 10,
            platform: { os: "linux", architecture: "amd64" },
          },
        ],
      }),
    );
    await assert.rejects(
      stageX8664Alpine({ baseRootfs: arm64Dir, outputCpio: path.join(tmp, "bad-arm.cpio"), requireOci: true }),
      /architecture mismatch.*arm64/,
    );

    // Reject arm64-only OCI index outright (no silent fallback).
    const armIdxDir = path.join(tmp, "oci-arm-index");
    writeOciLayoutDir(
      armIdxDir,
      buildOciLayoutFiles({
        architecture: "amd64",
        layers: [layer1],
        indexManifests: [
          {
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            digest: amd64Layout.manifestDigest,
            size: 10,
            platform: { os: "linux", architecture: "arm64" },
          },
        ],
      }),
    );
    await assert.rejects(
      stageX8664Alpine({ baseRootfs: armIdxDir, outputCpio: path.join(tmp, "bad-idx.cpio"), requireOci: true }),
      /no linux\/amd64 manifest/,
    );

    // Reject corrupt layer digest.
    const badDigestDir = path.join(tmp, "oci-bad-digest");
    writeOciLayoutDir(
      badDigestDir,
      buildOciLayoutFiles({ architecture: "amd64", layers: [layer1], corruptLayerDigest: true }),
    );
    await assert.rejects(
      stageX8664Alpine({ baseRootfs: badDigestDir, outputCpio: path.join(tmp, "bad-dig.cpio"), requireOci: true }),
      /digest mismatch/,
    );

    // Plain tar.gz overlay applies .wh.* whiteout directly against base rootfs.
    const overlayTar = path.join(tmp, "overlay.tar.gz");
    fs.writeFileSync(
      overlayTar,
      gzipSync(
        makeTar([
          { name: "etc/.wh.opaque-dir", data: "", mode: 0o644 },
          { name: "etc/overlay-marker", data: "ok\n", mode: 0o644 },
        ]),
      ),
    );
    const outOverlay = path.join(tmp, "with-overlay.cpio");
    const provOverlay = await stageX8664Alpine({
      baseRootfs: outDirCpio,
      overlays: [overlayTar],
      outputCpio: outOverlay,
      requireLibz: true,
      addDevConsole: true,
    });
    assert.equal(provOverlay.overlays[0].whiteoutsApplied, 1);
    const parsedOverlay = parseNewcCpio(fs.readFileSync(outOverlay));
    assert.equal(parsedOverlay.entries.has("etc/opaque-dir"), false);
    assert.equal(parsedOverlay.entries.has("etc/opaque-dir/fresh.txt"), false);
    assert.equal(parsedOverlay.entries.has("etc/overlay-marker"), true);
    const devConsole = parsedOverlay.entries.get("dev/console");
    assert.equal(devConsole?.mode, 0o020600);
    assert.equal(devConsole?.rdevmajor, 5);
    assert.equal(devConsole?.rdevminor, 1);
    const devNull = parsedOverlay.entries.get("dev/null");
    assert.equal(devNull?.mode, 0o020666);
    assert.equal(devNull?.rdevmajor, 1);
    assert.equal(devNull?.rdevminor, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("python zlib acceptance oracle enforces halt exit, parity, and real thunk hit deltas", () => {
  const sampleResult = {
    digest: "abc123",
    split_mismatch: 0,
    sizes: { "1": { crc32: "00000001", adler32: "00000002" } },
  };
  const makeLeg = (label, ok, bytes, overrides = {}) => ({
    label,
    exit: overrides.exit ?? { code: 0, kind: "halt", reason: "halt" },
    stdout: [
      "Z3_BOOT_OS=3.21.3",
      "Z3_BOOT_ARCH=x86_64",
      `PY_ZLIB_RESULT=${JSON.stringify(overrides.result ?? sampleResult)}`,
      `PY_ZLIB_EXIT=${overrides.pyExit ?? 0}`,
      `Z3_THUNK_STATS=${JSON.stringify({ thunk_ok: ok, bytes_thunked: bytes })}`,
      "Z3_POWERDOWN=1",
    ].join("\n"),
    stderr: overrides.stderr ?? "reboot: Power down\nkernel exited: halt (code 0)\n",
  });

  const passing = [
    makeLeg("stock-disabled", 0, 0),
    makeLeg("stock-enabled", 0, 0),
    makeLeg("thunk-disabled", 0, 0),
    makeLeg("thunk-enabled", 12, 1376256),
  ];
  assert.equal(evaluatePythonZlibRuns(passing).ok, true);

  // Reject non-halt exit.
  const badExit = [...passing.slice(0, 3), makeLeg("thunk-enabled", 12, 1376256, { exit: { code: 0, kind: "exit", reason: "timeout" } })];
  assert.equal(evaluatePythonZlibRuns(badExit).ok, false);

  // Reject fallback masquerading as thunk.
  const fakeThunk = [...passing.slice(0, 3), makeLeg("thunk-enabled", 0, 0)];
  assert.equal(evaluatePythonZlibRuns(fakeThunk).ok, false);

  // Reject checksum mismatch.
  const badDigest = [...passing.slice(0, 3), makeLeg("thunk-enabled", 12, 1376256, { result: { ...sampleResult, digest: "deadbeef" } })];
  assert.equal(evaluatePythonZlibRuns(badDigest).ok, false);

  // Reject unexpected thunk hit when disabled or on stock.
  const leakDisabled = [passing[0], passing[1], makeLeg("thunk-disabled", 1, 100), passing[3]];
  assert.equal(evaluatePythonZlibRuns(leakDisabled).ok, false);
});

test("glibc multiarch merged-/usr layout, ld.so.conf.d, and libz exports verify cleanly", () => {
  const manifest = loadDefaultManifest(path.join(__dirname, "manifest-glibc.json"));
  assert.equal(manifest.distro.name, "debian");
  assert.deepEqual(manifest.loaderPolicy.allowedInterpreters, ["/lib64/ld-linux-x86-64.so.2"]);
  assert.equal(manifest.loaderPolicy.useLdSoConf, true);

  const entries = new Map();
  const dir = (name) => entries.set(name, { name, mode: 0o040755, nlink: 2, data: Buffer.alloc(0) });
  const file = (name, data, mode = 0o100755) => entries.set(name, { name, mode, nlink: 1, data: Buffer.from(data) });
  const link = (name, target) => entries.set(name, { name, mode: 0o120777, nlink: 1, data: Buffer.from(target, "utf8") });

  dir(".");
  dir("etc");
  dir("etc/ld.so.conf.d");
  dir("usr");
  dir("usr/bin");
  dir("usr/lib");
  dir("usr/lib/x86_64-linux-gnu");
  dir("usr/lib64");
  dir("opt");
  dir("opt/custom-lib");
  // Debian merged-/usr top-level symlinks.
  link("bin", "usr/bin");
  link("lib", "usr/lib");
  link("lib64", "usr/lib64");

  file("etc/debian_version", "12.9\n", 0o100644);
  file("etc/ld.so.conf", "include /etc/ld.so.conf.d/*.conf\n", 0o100644);
  file("etc/ld.so.conf.d/custom.conf", "/opt/custom-lib\n", 0o100644);

  file("usr/bin/sh", makeElf64({ interp: "/lib64/ld-linux-x86-64.so.2", needed: ["libc.so.6"] }), 0o100755);
  file(
    "usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2",
    makeElf64({ soname: "ld-linux-x86-64.so.2" }),
    0o100755,
  );
  link("usr/lib64/ld-linux-x86-64.so.2", "../lib/x86_64-linux-gnu/ld-linux-x86-64.so.2");
  file("usr/lib/x86_64-linux-gnu/libc.so.6", makeElf64({ soname: "libc.so.6" }), 0o100755);
  file(
    "usr/lib/x86_64-linux-gnu/libz.so.1.2.13",
    makeElf64({ soname: "libz.so.1", exports: DEFAULT_REQUIRED_LIBZ_SYMBOLS }),
    0o100755,
  );
  link("usr/lib/x86_64-linux-gnu/libz.so.1", "libz.so.1.2.13");
  file("opt/custom-lib/libextra.so.1", makeElf64({ soname: "libextra.so.1" }), 0o100755);
  file(
    "usr/bin/python3",
    makeElf64({
      interp: "/lib64/ld-linux-x86-64.so.2",
      needed: ["libc.so.6", "libz.so.1", "libextra.so.1"],
    }),
    0o100755,
  );

  const report = verifyX8664Archive(parseNewcCpio(writeReproducibleNewcCpio(entries)), {
    allowedInterpreters: manifest.loaderPolicy.allowedInterpreters,
    defaultLibrarySearchPaths: manifest.loaderPolicy.defaultLibrarySearchPaths,
    requiredEntries: manifest.requiredEntries,
    expectedLibcSoname: manifest.loaderPolicy.expectedLibcSoname,
    expectedLibzSoname: manifest.loaderPolicy.expectedLibzSoname,
    requiredLibzSymbols: manifest.loaderPolicy.requiredLibzSymbols,
    useLdSoConf: true,
    requireLibz: true,
  });
  assert.equal(report.ok, true, report.errors.join("; "));
  assert.equal(report.debianVersion, "12.9");
  assert.equal(report.libcPresent, true);
  assert.equal(report.libz.present, true);
  assert.deepEqual(report.ldSoConfSearchPaths, ["opt/custom-lib"]);
  assert.deepEqual(report.interpreters, ["/lib64/ld-linux-x86-64.so.2"]);
  assert.deepEqual(report.libz.verifiedSymbols, DEFAULT_REQUIRED_LIBZ_SYMBOLS);
});

test("parsePaxRecords counts raw UTF-8 bytes and rejects malformed records", () => {
  const paxRecord = (key, value) => {
    const body = Buffer.from(` ${key}=${value}\n`, "utf8");
    let total = body.length + String(body.length).length;
    while (String(total).length + body.length !== total) {
      total = String(total).length + body.length;
    }
    return Buffer.concat([Buffer.from(String(total), "ascii"), body]);
  };

  const longDir = `usr/share/${"a".repeat(95)}`;
  const longPath = `${longDir}/日本語-©-🚀.txt`;
  const longLink = `../${"b".repeat(100)}/日本語-link`;
  const blob = Buffer.concat([
    paxRecord("comment", "© 2026 日本語 🚀"),
    paxRecord("path", longPath),
    paxRecord("linkpath", longLink),
    paxRecord("size", "4"),
    Buffer.concat([Buffer.from("24 SCHILY.xattr.cap=", "ascii"), Buffer.from([0x01, 0x00, 0xff]), Buffer.from("\n", "ascii")]),
  ]);

  const parsed = parsePaxRecords(blob);
  assert.equal(parsed.comment, "© 2026 日本語 🚀");
  assert.equal(parsed.path, longPath);
  assert.equal(parsed.linkpath, longLink);
  assert.equal(parsed.size, "4");
  assert.equal(typeof parsed["SCHILY.xattr.cap"], "string");

  // Also test real TAR extraction with multi-byte UTF-8 PAX path > 100 bytes.
  const paxBuf = Buffer.concat([paxRecord("path", longPath)]);
  const tarBuf = makeTar([
    { name: "PaxHeader/item", typeFlag: "x", data: paxBuf, size: paxBuf.length },
    { name: "fallback", typeFlag: "0", data: Buffer.from("ok\n", "utf8"), mode: 0o644 },
  ]);
  const tarEntries = new Map();
  const tarLinks = new Map();
  extractTarLayerInto(tarBuf, tarEntries, tarLinks);
  assert.equal(tarEntries.get(longPath)?.data.toString("utf8"), "ok\n");

  // Negative malformed cases.
  assert.throws(() => parsePaxRecords(Buffer.from("0 path=a\n", "utf8")), /length/);
  assert.throws(() => parsePaxRecords(Buffer.from("-5 path=a\n", "utf8")), /length/);
  assert.throws(() => parsePaxRecords(Buffer.from("abc path=a\n", "utf8")), /length/);
  assert.throws(() => parsePaxRecords(Buffer.from("99 path=a\n", "utf8")), /length/);
  assert.throws(() => parsePaxRecords(Buffer.from("10 path=ab", "utf8")), /trailing newline/);
  assert.throws(() => parsePaxRecords(Buffer.from("nospace", "utf8")), /space delimiter/);
});
