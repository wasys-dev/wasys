// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export const ELF_CLASS_64 = 2;
export const ELF_DATA_LSB = 1;
export const ELF_MACHINE_X86_64 = 62;
export const ELF_MACHINE_AARCH64 = 183;

export const PT_LOAD = 1;
export const PT_DYNAMIC = 2;
export const PT_INTERP = 3;

export const DT_NULL = 0n;
export const DT_NEEDED = 1n;
export const DT_STRTAB = 5n;
export const DT_STRSZ = 10n;
export const DT_SONAME = 14n;
export const DT_RPATH = 15n;
export const DT_RUNPATH = 29n;

export const DEFAULT_ALLOWED_INTERPRETERS = ["/lib/ld-musl-x86_64.so.1"];
export const DEFAULT_LIB_SEARCH_PATHS = ["lib", "usr/lib"];
export const DEFAULT_REQUIRED_ENTRIES = ["/bin/busybox", "/bin/sh"];

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const S_IFCHR = 0o020000;
const S_IFBLK = 0o060000;
const S_IFIFO = 0o010000;
const ALLOWED_MODES = new Set([S_IFDIR, S_IFREG, S_IFLNK, S_IFCHR, S_IFBLK, S_IFIFO]);

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");

function align4(n) {
  return (n + 3) & ~3;
}

export function normalizeArchivePath(raw, allowRoot = false) {
  if (typeof raw !== "string") throw new Error(`Invalid archive path: ${String(raw)}`);
  if (allowRoot && (raw === "." || raw === "./" || raw === "/")) return ".";
  let name = raw;
  if (name.startsWith("./")) name = name.slice(2);
  else if (name.startsWith("/")) name = name.slice(1);
  if (!name || /[\\:\x00-\x1f\x7f]/.test(name)) {
    throw new Error(`Unsafe archive path: ${JSON.stringify(raw)}`);
  }
  const parts = name.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error(`Unsafe archive path: ${JSON.stringify(raw)}`);
  }
  return name;
}

function normalizeSymlinkJoin(parentDir, target) {
  if (!target || /[\x00-\x1f\x7f\\]/.test(target)) {
    throw new Error(`Invalid symlink target: ${JSON.stringify(target)}`);
  }
  const absolute = target.startsWith("/");
  const baseParts = absolute || !parentDir ? [] : parentDir.split("/");
  for (const part of target.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!baseParts.length) {
        if (absolute) continue;
        throw new Error(`Symlink escapes root: ${JSON.stringify(target)}`);
      }
      baseParts.pop();
    } else {
      baseParts.push(part);
    }
  }
  return baseParts.length ? baseParts.join("/") : ".";
}

function isGzipBuffer(buf) {
  return buf.length >= 2 && buf[0] === GZIP_MAGIC_0 && buf[1] === GZIP_MAGIC_1;
}

export function isForbiddenEntryPath(archivePath) {
  if (archivePath === ".") return null;
  const parts = archivePath.split("/");
  const base = parts[parts.length - 1];
  const lowerBase = base.toLowerCase();
  for (const part of parts) {
    const lowerPart = part.toLowerCase();
    if (lowerPart === "wafex" || lowerPart === "fex" || lowerPart === "fexserver") {
      return `forbidden runtime segment '${part}'`;
    }
  }
  if (/^(wafex|libwafex|fex|fexserver|libfex)($|[._-])/.test(lowerBase)) {
    return `forbidden runtime artifact '${base}'`;
  }
  if (/^(ld-musl-aarch64|libc\.musl-aarch64|ld-linux-aarch64)/.test(lowerBase)) {
    return `forbidden arm64 loader/libc '${base}'`;
  }
  return null;
}

export function isElfBuffer(data) {
  return data.length >= 4 && data.subarray(0, 4).equals(ELF_MAGIC);
}

function readCString(buf, start, limit) {
  if (start < 0 || start >= limit || limit > buf.length) {
    throw new Error(`ELF string offset out of range: ${start} (limit ${limit})`);
  }
  let end = start;
  while (end < limit && buf[end] !== 0) end++;
  if (end === limit) {
    throw new Error(`Unterminated ELF string at offset ${start}`);
  }
  return utf8.decode(buf.subarray(start, end));
}

function vaddrToFileOffset(loads, vaddrBig) {
  for (const seg of loads) {
    if (vaddrBig >= seg.vaddr && vaddrBig < seg.vaddr + seg.filesz) {
      const off = seg.offset + (vaddrBig - seg.vaddr);
      return { offset: off, segEnd: seg.offset + seg.filesz };
    }
  }
  return null;
}

export function parseElf64(bytes, label = "<memory>") {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (data.length < 64) {
    throw new Error(`Truncated ELF64 header in ${label}: ${data.length} bytes`);
  }
  if (!isElfBuffer(data)) {
    throw new Error(`Invalid ELF magic in ${label}`);
  }
  const eiClass = data[4];
  const eiData = data[5];
  if (eiClass !== ELF_CLASS_64) {
    throw new Error(`Unsupported ELF class ${eiClass} in ${label} (expected ELF64=2)`);
  }
  if (eiData !== ELF_DATA_LSB) {
    throw new Error(`Unsupported ELF endianness ${eiData} in ${label} (expected LSB=1)`);
  }

  const eType = data.readUInt16LE(16);
  const eMachine = data.readUInt16LE(18);
  const ePhoff = data.readBigUInt64LE(32);
  const ePhentsize = data.readUInt16LE(54);
  const ePhnum = data.readUInt16LE(56);

  const loads = [];
  let interp = null;
  let dynamicSeg = null;

  if (ePhnum > 0) {
    if (ePhentsize < 56) {
      throw new Error(`Invalid ELF64 e_phentsize ${ePhentsize} in ${label}`);
    }
    const tableEnd = ePhoff + BigInt(ePhnum) * BigInt(ePhentsize);
    if (ePhoff > BigInt(data.length) || tableEnd > BigInt(data.length)) {
      throw new Error(`ELF64 program header table out of bounds in ${label}`);
    }
    const phoffNum = Number(ePhoff);
    for (let i = 0; i < ePhnum; i++) {
      const off = phoffNum + i * ePhentsize;
      const pType = data.readUInt32LE(off);
      const pOffset = data.readBigUInt64LE(off + 8);
      const pVaddr = data.readBigUInt64LE(off + 16);
      const pFilesz = data.readBigUInt64LE(off + 32);
      if (pType === PT_LOAD) {
        if (pOffset + pFilesz > BigInt(data.length)) {
          throw new Error(`ELF64 PT_LOAD out of bounds in ${label}`);
        }
        loads.push({ offset: pOffset, vaddr: pVaddr, filesz: pFilesz });
      } else if (pType === PT_INTERP) {
        if (pFilesz === 0n || pOffset + pFilesz > BigInt(data.length)) {
          throw new Error(`ELF64 PT_INTERP out of bounds in ${label}`);
        }
        const start = Number(pOffset);
        const end = Number(pOffset + pFilesz);
        interp = readCString(data, start, end);
      } else if (pType === PT_DYNAMIC) {
        if (pOffset + pFilesz > BigInt(data.length)) {
          throw new Error(`ELF64 PT_DYNAMIC out of bounds in ${label}`);
        }
        dynamicSeg = { offset: Number(pOffset), size: Number(pFilesz) };
      }
    }
  }

  const needed = [];
  let soname = null;
  let rpath = null;
  let runpath = null;

  if (dynamicSeg && dynamicSeg.size >= 16) {
    let strtabVaddr = null;
    let strsz = null;
    const neededOffs = [];
    let sonameOff = null;
    let rpathOff = null;
    let runpathOff = null;
    const limit = dynamicSeg.offset + dynamicSeg.size;
    for (let pos = dynamicSeg.offset; pos + 16 <= limit; pos += 16) {
      const dTag = data.readBigUInt64LE(pos);
      const dVal = data.readBigUInt64LE(pos + 8);
      if (dTag === DT_NULL) break;
      if (dTag === DT_NEEDED) neededOffs.push(dVal);
      else if (dTag === DT_STRTAB) strtabVaddr = dVal;
      else if (dTag === DT_STRSZ) strsz = dVal;
      else if (dTag === DT_SONAME) sonameOff = dVal;
      else if (dTag === DT_RPATH) rpathOff = dVal;
      else if (dTag === DT_RUNPATH) runpathOff = dVal;
    }

    const wantsStrings = neededOffs.length > 0 || sonameOff !== null || rpathOff !== null || runpathOff !== null;
    if (wantsStrings) {
      if (strtabVaddr === null) {
        throw new Error(`ELF64 PT_DYNAMIC lacks DT_STRTAB in ${label}`);
      }
      const mapped = vaddrToFileOffset(loads, strtabVaddr);
      if (!mapped) {
        throw new Error(`ELF64 DT_STRTAB vaddr 0x${strtabVaddr.toString(16)} unmapped in ${label}`);
      }
      const strStart = Number(mapped.offset);
      const maxEnd = Number(mapped.segEnd);
      const strEnd = strsz !== null ? Math.min(maxEnd, Number(mapped.offset + strsz)) : maxEnd;
      if (strsz !== null && mapped.offset + strsz > BigInt(data.length)) {
        throw new Error(`ELF64 DT_STRSZ exceeds file bounds in ${label}`);
      }
      const lookup = (relBig) => {
        const rel = Number(relBig);
        if (!Number.isSafeInteger(rel) || rel < 0 || strStart + rel >= strEnd) {
          throw new Error(`ELF64 dynamic string offset ${relBig.toString()} out of bounds in ${label}`);
        }
        return readCString(data, strStart + rel, strEnd);
      };
      for (const rel of neededOffs) needed.push(lookup(rel));
      if (sonameOff !== null) soname = lookup(sonameOff);
      if (rpathOff !== null) rpath = lookup(rpathOff);
      if (runpathOff !== null) runpath = lookup(runpathOff);
    }
  }

  return {
    label,
    class: eiClass,
    data: eiData,
    type: eType,
    machine: eMachine,
    interp,
    isDynamic: interp !== null || dynamicSeg !== null,
    needed,
    soname,
    rpath,
    runpath,
  };
}

export function parseNewcCpio(input, { allowGzip = true } = {}) {
  const rawInput = Buffer.isBuffer(input) ? input : Buffer.from(input);
  let bytes = rawInput;
  let format = "newc";
  if (isGzipBuffer(rawInput)) {
    if (!allowGzip) throw new Error("Gzip-compressed cpio is not allowed");
    bytes = gunzipSync(rawInput);
    format = "newc.gz";
  }

  const entries = new Map();
  const links = new Map();
  let offset = 0;
  let trailer = false;

  while (offset + 110 <= bytes.length) {
    const header = bytes.toString("latin1", offset, offset + 110);
    if (!/^(070701|070702)[0-9a-fA-F]{104}$/.test(header)) {
      throw new Error(`Invalid newc header at offset ${offset}`);
    }
    const fields = Array.from({ length: 13 }, (_, i) =>
      Number.parseInt(header.slice(6 + i * 8, 14 + i * 8), 16),
    );
    const [, mode, uid, gid, nlink, mtime, size, devmajor, devminor, rdevmajor, rdevminor, nameSize, checksum] = fields;
    const nameStart = offset + 110;
    const nameEnd = nameStart + nameSize;
    if (!nameSize || nameSize > 4096 || nameEnd > bytes.length || bytes[nameEnd - 1] !== 0 ||
        bytes.subarray(nameStart, nameEnd - 1).includes(0)) {
      throw new Error(`Invalid newc name at offset ${offset}`);
    }
    const rawName = utf8.decode(bytes.subarray(nameStart, nameEnd - 1));
    const dataStart = align4(nameEnd);
    const dataEnd = dataStart + size;
    const next = align4(dataEnd);
    if (next > bytes.length) {
      throw new Error(`Truncated newc entry: ${rawName}`);
    }
    if (bytes.subarray(nameEnd, dataStart).some(Boolean) || bytes.subarray(dataEnd, next).some(Boolean)) {
      throw new Error(`Nonzero newc padding: ${rawName}`);
    }
    const data = Buffer.from(bytes.subarray(dataStart, dataEnd));
    if (header.startsWith("070702")) {
      let sum = 0;
      for (const byte of data) sum = (sum + byte) >>> 0;
      if (sum !== checksum) throw new Error(`Invalid newc checksum: ${rawName}`);
    } else if (checksum !== 0) {
      throw new Error(`Invalid newc checksum: ${rawName}`);
    }

    if (rawName === "TRAILER!!!") {
      if (fields.some((v, i) => v !== (i === 4 ? 1 : i === 11 ? 11 : 0)) ||
          bytes.subarray(next).some(Boolean)) {
        throw new Error("Invalid newc trailer or trailing data after TRAILER!!!");
      }
      trailer = true;
      break;
    }

    const name = normalizeArchivePath(rawName, true);
    if (entries.has(name)) {
      throw new Error(`Duplicate newc entry: ${name}`);
    }
    if (name !== ".") {
      const slash = name.lastIndexOf("/");
      const parent = slash < 0 ? "." : name.slice(0, slash);
      const parentEntry = entries.get(parent);
      if (!parentEntry || (parentEntry.mode & S_IFMT) !== S_IFDIR) {
        throw new Error(`Invalid newc parent for ${name}: missing directory ${parent}`);
      }
    }

    const type = mode & S_IFMT;
    if (mode > 0o177777 || !ALLOWED_MODES.has(type) || !nlink ||
        (type !== S_IFDIR && nlink !== 1) ||
        (type !== S_IFREG && type !== S_IFLNK && size !== 0) ||
        (name === "." && type !== S_IFDIR)) {
      throw new Error(`Invalid newc structure: ${name}`);
    }

    const entry = {
      name,
      mode,
      type,
      uid,
      gid,
      nlink,
      mtime,
      size,
      devmajor,
      devminor,
      rdevmajor,
      rdevminor,
      data,
    };
    entries.set(name, entry);

    if (type === S_IFLNK) {
      const target = utf8.decode(data);
      const parent = name.includes("/") ? name.slice(0, name.lastIndexOf("/")) : "";
      links.set(name, { rawTarget: target, resolvedTarget: normalizeSymlinkJoin(parent, target) });
    }

    offset = next;
  }

  if (!trailer) {
    throw new Error("Missing newc TRAILER!!!");
  }

  return {
    entries,
    links,
    format,
    rawBytes: rawInput.length,
    uncompressedBytes: bytes.length,
    sha256: sha256Hex(rawInput),
    uncompressedSha256: sha256Hex(bytes),
  };
}

function encodeNewcRecord(name, { mode, nlink, data, rdevmajor = 0, rdevminor = 0 }, ino) {
  const nameBytes = Buffer.from(`${name}\0`, "utf8");
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data ?? []);
  const header = Buffer.alloc(110);
  header.write("070701", 0, "ascii");
  const fields = [
    ino, mode, 0, 0, nlink, 0, payload.length,
    0, 0, rdevmajor, rdevminor, nameBytes.length, 0,
  ];
  fields.forEach((value, index) => {
    header.write((value >>> 0).toString(16).padStart(8, "0"), 6 + index * 8, "ascii");
  });
  const namePad = Buffer.alloc(align4(110 + nameBytes.length) - (110 + nameBytes.length));
  const dataPad = Buffer.alloc(align4(payload.length) - payload.length);
  return Buffer.concat([header, nameBytes, namePad, payload, dataPad]);
}

export function writeReproducibleNewcCpio(entries, { gzip = false } = {}) {
  const sortedNames = [...entries.keys()].sort((a, b) => {
    if (a === ".") return -1;
    if (b === ".") return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });

  const chunks = [];
  let ino = 1;
  for (const name of sortedNames) {
    const entry = entries.get(name);
    const type = entry.mode & S_IFMT;
    if (name !== ".") {
      const slash = name.lastIndexOf("/");
      const parent = slash < 0 ? "." : name.slice(0, slash);
      const parentEntry = entries.get(parent);
      if (!parentEntry || (parentEntry.mode & S_IFMT) !== S_IFDIR) {
        throw new Error(`Cannot pack ${name}: missing parent directory ${parent}`);
      }
    }
    let normalizedMode = entry.mode & 0o177777;
    if (type === S_IFLNK) normalizedMode = S_IFLNK | 0o777;
    else if (type === S_IFDIR && name === "tmp") normalizedMode = S_IFDIR | 0o1777;
    const nlink = type === S_IFDIR ? Math.max(2, entry.nlink || 2) : 1;
    const data = type === S_IFREG || type === S_IFLNK ? entry.data : Buffer.alloc(0);
    chunks.push(
      encodeNewcRecord(
        name,
        {
          mode: normalizedMode,
          nlink,
          data,
          rdevmajor: entry.rdevmajor || 0,
          rdevminor: entry.rdevminor || 0,
        },
        ino++,
      ),
    );
  }

  chunks.push(encodeNewcRecord("TRAILER!!!", { mode: 0, nlink: 1, data: Buffer.alloc(0) }, 0));
  const raw = Buffer.concat(chunks);
  if (!gzip) return raw;
  return gzipSync(raw, { level: 9 });
}

export async function loadRootfsDirectory(rootDir) {
  const realRoot = await fsp.realpath(rootDir);
  const entries = new Map();
  const links = new Map();

  async function walk(relDir) {
    const absDir = relDir === "." ? realRoot : path.join(realRoot, relDir);
    const stat = await fsp.lstat(absDir);
    entries.set(relDir, {
      name: relDir,
      mode: S_IFDIR | (stat.mode & 0o7777),
      type: S_IFDIR,
      uid: 0,
      gid: 0,
      nlink: 2,
      mtime: 0,
      size: 0,
      devmajor: 0,
      devminor: 0,
      rdevmajor: 0,
      rdevminor: 0,
      data: Buffer.alloc(0),
    });

    const dirents = await fsp.readdir(absDir, { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const dirent of dirents) {
      const relPath = relDir === "." ? dirent.name : `${relDir}/${dirent.name}`;
      const norm = normalizeArchivePath(relPath, false);
      const absPath = path.join(realRoot, norm);
      const lst = await fsp.lstat(absPath);

      if (lst.isDirectory()) {
        await walk(norm);
      } else if (lst.isFile()) {
        const data = await fsp.readFile(absPath);
        entries.set(norm, {
          name: norm,
          mode: S_IFREG | (lst.mode & 0o7777),
          type: S_IFREG,
          uid: 0,
          gid: 0,
          nlink: 1,
          mtime: 0,
          size: data.length,
          devmajor: 0,
          devminor: 0,
          rdevmajor: 0,
          rdevminor: 0,
          data,
        });
      } else if (lst.isSymbolicLink()) {
        const rawTarget = await fsp.readlink(absPath);
        const parent = norm.includes("/") ? norm.slice(0, norm.lastIndexOf("/")) : "";
        const resolvedTarget = normalizeSymlinkJoin(parent, rawTarget);
        const data = Buffer.from(rawTarget, "utf8");
        entries.set(norm, {
          name: norm,
          mode: S_IFLNK | 0o777,
          type: S_IFLNK,
          uid: 0,
          gid: 0,
          nlink: 1,
          mtime: 0,
          size: data.length,
          devmajor: 0,
          devminor: 0,
          rdevmajor: 0,
          rdevminor: 0,
          data,
        });
        links.set(norm, { rawTarget, resolvedTarget });
      } else {
        throw new Error(`Unsupported file type in rootfs directory: ${norm}`);
      }
    }
  }

  await walk(".");
  return { entries, links, format: "directory" };
}

export async function loadArchiveOrDirectory(inputPath) {
  const st = await fsp.stat(inputPath);
  if (st.isDirectory()) {
    return loadRootfsDirectory(inputPath);
  }
  const bytes = await fsp.readFile(inputPath);
  return parseNewcCpio(bytes, { allowGzip: true });
}

export function resolveVfsPath(entries, links, inputPath, maxDepth = 40) {
  let current = normalizeArchivePath(inputPath, true);
  const visited = new Set();
  for (let depth = 0; depth <= maxDepth; depth++) {
    if (!entries.has(current)) return null;
    const entry = entries.get(current);
    if ((entry.mode & S_IFMT) !== S_IFLNK) {
      return entry;
    }
    if (visited.has(current)) {
      throw new Error(`Cyclic symlink: ${inputPath} (loop at ${current})`);
    }
    visited.add(current);
    const link = links.get(current);
    if (!link) throw new Error(`Missing symlink metadata for ${current}`);
    current = link.resolvedTarget;
  }
  throw new Error(`Too many symlink levels resolving ${inputPath}`);
}

function expandSearchPaths(rawList, originDir, defaultPaths) {
  const out = [];
  const seen = new Set();
  const push = (dir) => {
    const expanded = dir.replaceAll("$ORIGIN", originDir === "." ? "" : originDir);
    if (!expanded || /[\x00-\x1f\x7f\\]/.test(expanded)) return;
    const parts = [];
    let escaped = false;
    for (const part of expanded.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!parts.length) {
          escaped = true;
          break;
        }
        parts.pop();
      } else {
        parts.push(part);
      }
    }
    if (escaped || !parts.length) return;
    const cleaned = parts.join("/");
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  };
  if (rawList) {
    for (const item of rawList.split(":")) push(item);
  }
  for (const item of defaultPaths) push(item);
  return out;
}

function parseShebang(data) {
  if (data.length < 2 || data[0] !== 0x23 || data[1] !== 0x21) return null;
  const nl = data.indexOf(0x0a);
  const lineEnd = nl === -1 ? Math.min(data.length, 256) : Math.min(nl, 256);
  const line = data.subarray(2, lineEnd).toString("utf8").trim();
  if (!line) return null;
  const tokens = line.split(/\s+/);
  return { interpreter: tokens[0], args: tokens.slice(1) };
}

export function verifyX8664Archive(parsed, options = {}) {
  const {
    allowedInterpreters = DEFAULT_ALLOWED_INTERPRETERS,
    defaultLibrarySearchPaths = DEFAULT_LIB_SEARCH_PATHS,
    requiredEntries = DEFAULT_REQUIRED_ENTRIES,
    expectedAlpineRelease = null,
    expectedLibzSoname = "libz.so.1",
    expectedLibcSoname = "libc.musl-x86_64.so.1",
    requireLibz = false,
    scanAllElfs = true,
    strictSymlinks = true,
    forbidArm64Substitution = true,
    forbidWafexOrFex = true,
  } = options;

  const { entries, links } = parsed;
  const allowedInterpSet = new Set(allowedInterpreters);
  const errors = [];
  const rejectedEntries = [];
  const wrongArchEntries = [];
  const missingRequired = [];
  const missingNeeded = [];
  const symlinkErrors = [];
  const interpreters = new Set();
  const parsedElfs = new Map();

  let emX8664Count = 0;
  let staticCount = 0;
  let dynamicCount = 0;
  let scriptCount = 0;
  let libzPath = null;
  let libcPath = null;
  let alpineRelease = null;

  const releaseEntry = entries.get("etc/alpine-release");
  if (releaseEntry && (releaseEntry.mode & S_IFMT) === S_IFREG) {
    alpineRelease = releaseEntry.data.toString("utf8").trim();
    if (expectedAlpineRelease && alpineRelease !== expectedAlpineRelease) {
      errors.push(`Alpine release mismatch: got '${alpineRelease}', expected '${expectedAlpineRelease}'`);
    }
  } else if (expectedAlpineRelease) {
    errors.push(`Missing /etc/alpine-release (expected '${expectedAlpineRelease}')`);
  }

  for (const name of entries.keys()) {
    const reason = isForbiddenEntryPath(name);
    if (reason) {
      const isArm64Reason = reason.includes("arm64");
      if ((isArm64Reason && forbidArm64Substitution) || (!isArm64Reason && forbidWafexOrFex)) {
        rejectedEntries.push({ path: name, reason });
        errors.push(`Rejected entry /${name}: ${reason}`);
      }
    }
  }

  if (strictSymlinks) {
    for (const [name] of links) {
      try {
        const target = resolveVfsPath(entries, links, name);
        if (!target) {
          symlinkErrors.push({ path: name, reason: "dangling symlink" });
          errors.push(`Dangling symlink: /${name}`);
        }
      } catch (err) {
        symlinkErrors.push({ path: name, reason: err.message });
        errors.push(`Invalid symlink /${name}: ${err.message}`);
      }
    }
  }

  function inspectElfEntry(entry) {
    if (parsedElfs.has(entry.name)) return parsedElfs.get(entry.name);
    let info;
    try {
      info = parseElf64(entry.data, `/${entry.name}`);
    } catch (err) {
      errors.push(err.message);
      wrongArchEntries.push({ path: entry.name, reason: err.message });
      parsedElfs.set(entry.name, null);
      return null;
    }
    parsedElfs.set(entry.name, info);
    if (info.machine !== ELF_MACHINE_X86_64) {
      const archName = info.machine === ELF_MACHINE_AARCH64 ? "EM_AARCH64 (183)" : `e_machine=${info.machine}`;
      const msg = `Wrong ELF architecture in /${entry.name}: ${archName}, expected EM_X86_64 (62)`;
      errors.push(msg);
      wrongArchEntries.push({ path: entry.name, machine: info.machine, reason: msg });
      return info;
    }
    emX8664Count++;
    if (info.interp !== null) {
      dynamicCount++;
      interpreters.add(info.interp);
      if (!allowedInterpSet.has(info.interp)) {
        errors.push(`Disallowed PT_INTERP in /${entry.name}: '${info.interp}' (allowed: ${[...allowedInterpSet].join(", ")})`);
      } else {
        let loaderEntry = null;
        try {
          loaderEntry = resolveVfsPath(entries, links, info.interp);
        } catch (err) {
          errors.push(`Invalid PT_INTERP target '${info.interp}' for /${entry.name}: ${err.message}`);
        }
        if (!loaderEntry || (loaderEntry.mode & S_IFMT) !== S_IFREG) {
          errors.push(`Missing dynamic loader '${info.interp}' required by /${entry.name}`);
        } else if (!isElfBuffer(loaderEntry.data)) {
          errors.push(`Dynamic loader '${info.interp}' is not an ELF binary`);
        } else {
          const loaderInfo = inspectElfEntry(loaderEntry);
          if (!loaderInfo || loaderInfo.machine !== ELF_MACHINE_X86_64) {
            errors.push(`Dynamic loader '${info.interp}' is not valid EM_X86_64 ELF64`);
          }
        }
      }
    } else if (!info.isDynamic) {
      staticCount++;
    } else {
      dynamicCount++;
    }

    const originDir = entry.name.includes("/") ? entry.name.slice(0, entry.name.lastIndexOf("/")) : ".";
    const searchPaths = expandSearchPaths(info.runpath || info.rpath, originDir, defaultLibrarySearchPaths);
    for (const soname of info.needed) {
      let resolved = null;
      for (const dir of searchPaths) {
        const candidate = `${dir}/${soname}`;
        try {
          const target = resolveVfsPath(entries, links, candidate);
          if (target && (target.mode & S_IFMT) === S_IFREG) {
            resolved = target;
            break;
          }
        } catch {
          // Reported under symlinkErrors if strictSymlinks is enabled.
        }
      }
      if (!resolved) {
        missingNeeded.push({ binary: entry.name, needed: soname, searched: searchPaths });
        errors.push(`Unresolved DT_NEEDED '${soname}' for /${entry.name} (searched: ${searchPaths.join(", ")})`);
      } else if (!isElfBuffer(resolved.data)) {
        errors.push(`DT_NEEDED '${soname}' resolved to non-ELF /${resolved.name} for /${entry.name}`);
      } else {
        inspectElfEntry(resolved);
      }
    }
    return info;
  }

  for (const libDir of defaultLibrarySearchPaths) {
    if (!libzPath && expectedLibzSoname) {
      try {
        const z = resolveVfsPath(entries, links, `${libDir}/${expectedLibzSoname}`);
        if (z && (z.mode & S_IFMT) === S_IFREG && isElfBuffer(z.data)) libzPath = `/${z.name}`;
      } catch {
        // Ignore; handled by symlink check.
      }
    }
    if (!libcPath && expectedLibcSoname) {
      try {
        const c = resolveVfsPath(entries, links, `${libDir}/${expectedLibcSoname}`);
        if (c && (c.mode & S_IFMT) === S_IFREG && isElfBuffer(c.data)) libcPath = `/${c.name}`;
      } catch {
        // Ignore; handled by symlink check.
      }
    }
  }

  if (requireLibz && !libzPath) {
    errors.push(`Missing required ${expectedLibzSoname} in ${defaultLibrarySearchPaths.join("/")}`);
  }

  if (scanAllElfs) {
    for (const entry of entries.values()) {
      if ((entry.mode & S_IFMT) === S_IFREG && isElfBuffer(entry.data)) {
        inspectElfEntry(entry);
      }
    }
  }

  function verifyExecutablePath(rawReqPath, visitedScripts = new Set()) {
    let target = null;
    try {
      target = resolveVfsPath(entries, links, rawReqPath);
    } catch (err) {
      missingRequired.push({ path: rawReqPath, reason: err.message });
      errors.push(`Invalid required entry '${rawReqPath}': ${err.message}`);
      return;
    }
    if (!target) {
      missingRequired.push({ path: rawReqPath, reason: "not found" });
      errors.push(`Missing required entry '${rawReqPath}'`);
      return;
    }
    if ((target.mode & S_IFMT) !== S_IFREG) {
      missingRequired.push({ path: rawReqPath, reason: "not a regular file" });
      errors.push(`Required entry '${rawReqPath}' does not resolve to a regular file`);
      return;
    }
    if (!(target.mode & 0o111)) {
      missingRequired.push({ path: rawReqPath, reason: "not executable" });
      errors.push(`Required entry '${rawReqPath}' (/${target.name}) is not executable`);
      return;
    }
    if (isElfBuffer(target.data)) {
      inspectElfEntry(target);
      return;
    }
    const shebang = parseShebang(target.data);
    if (shebang) {
      scriptCount++;
      if (visitedScripts.has(target.name)) {
        errors.push(`Cyclic shebang interpreter at /${target.name}`);
        return;
      }
      visitedScripts.add(target.name);
      if (shebang.interpreter === "/usr/bin/env" && shebang.args.length > 0) {
        const tool = shebang.args[0];
        const envCandidate = entries.has(`usr/bin/${tool}`) ? `/usr/bin/${tool}` : `/bin/${tool}`;
        verifyExecutablePath(envCandidate, visitedScripts);
      } else {
        verifyExecutablePath(shebang.interpreter, visitedScripts);
      }
      return;
    }
    errors.push(`Required entry '${rawReqPath}' (/${target.name}) is neither ELF64 nor a #! script`);
  }

  for (const req of requiredEntries) {
    verifyExecutablePath(req);
  }

  return {
    ok: errors.length === 0,
    arch: "x86_64",
    format: parsed.format ?? "unknown",
    alpineRelease,
    entryCount: entries.size,
    symlinkCount: links.size,
    emX8664Count,
    staticCount,
    dynamicCount,
    scriptCount,
    interpreters: [...interpreters].sort(),
    libcPresent: libcPath !== null,
    libcPath,
    libzPresent: libzPath !== null,
    libzPath,
    missingRequired,
    missingNeeded,
    wrongArchEntries,
    rejectedEntries,
    symlinkErrors,
    errors,
  };
}

export function loadDefaultManifest(manifestPath) {
  return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
}
