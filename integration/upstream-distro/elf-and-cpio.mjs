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
export const DT_HASH = 4n;
export const DT_STRTAB = 5n;
export const DT_SYMTAB = 6n;
export const DT_STRSZ = 10n;
export const DT_SYMENT = 11n;
export const DT_SONAME = 14n;
export const DT_RPATH = 15n;
export const DT_RUNPATH = 29n;
export const DT_GNU_HASH = 0x6ffffef5n;

export const SHT_STRTAB = 3;
export const SHT_DYNSYM = 11;
export const ELF64_SYM_SIZE = 24;
export const SHN_UNDEF = 0;
export const STB_GLOBAL = 1;
export const STB_WEAK = 2;

export const DEFAULT_ALLOWED_INTERPRETERS = ["/lib/ld-musl-x86_64.so.1"];
export const DEFAULT_LIB_SEARCH_PATHS = ["lib", "usr/lib"];
export const DEFAULT_REQUIRED_ENTRIES = ["/bin/busybox", "/bin/sh"];
export const DEFAULT_REQUIRED_LIBZ_SYMBOLS = ["crc32", "adler32", "crc32_z", "adler32_z"];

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

export function normalizeSymlinkJoin(parentDir, target) {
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

export function isGzipBuffer(buf) {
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

function readExportedSymbols(data, symtabOff, symCount, symEntSize, strStart, strEnd, label) {
  const MAX_DYNSYMS = 65536;
  if (symEntSize < ELF64_SYM_SIZE) {
    throw new Error(`Invalid ELF64 symbol entry size ${symEntSize} in ${label}`);
  }
  const boundedCount = Math.min(symCount, MAX_DYNSYMS);
  if (symtabOff + boundedCount * symEntSize > data.length) {
    throw new Error(`ELF64 dynsym table out of bounds in ${label}`);
  }
  const exported = new Set();
  for (let i = 0; i < boundedCount; i++) {
    const pos = symtabOff + i * symEntSize;
    const stName = data.readUInt32LE(pos);
    const stInfo = data[pos + 4];
    const stShndx = data.readUInt16LE(pos + 6);
    const bind = stInfo >> 4;
    if (stShndx === SHN_UNDEF || (bind !== STB_GLOBAL && bind !== STB_WEAK) || stName === 0) {
      continue;
    }
    if (strStart + stName >= strEnd) {
      throw new Error(`ELF64 dynsym string offset ${stName} out of bounds in ${label}`);
    }
    const name = readCString(data, strStart + stName, strEnd);
    if (name) exported.add(name);
  }
  return exported;
}

export function parseElf64Exports(bytes, label = "<memory>") {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (data.length < 64 || !isElfBuffer(data)) {
    throw new Error(`Invalid ELF64 header in ${label}`);
  }
  if (data[4] !== ELF_CLASS_64 || data[5] !== ELF_DATA_LSB) {
    throw new Error(`Unsupported ELF class/endianness in ${label} (expected ELF64 LSB)`);
  }

  // 1) Prefer SHT_DYNSYM section header when present (standard GCC/Clang/Alpine/musl .so).
  const eShoff = data.readBigUInt64LE(40);
  const eShentsize = data.readUInt16LE(58);
  const eShnum = data.readUInt16LE(60);
  if (eShoff > 0n && eShnum > 0 && eShentsize >= 64) {
    const shTableEnd = eShoff + BigInt(eShnum) * BigInt(eShentsize);
    if (eShoff <= BigInt(data.length) && shTableEnd <= BigInt(data.length)) {
      const shoffNum = Number(eShoff);
      for (let i = 0; i < eShnum; i++) {
        const off = shoffNum + i * eShentsize;
        const shType = data.readUInt32LE(off + 4);
        if (shType !== SHT_DYNSYM) continue;
        const shOffset = data.readBigUInt64LE(off + 24);
        const shSize = data.readBigUInt64LE(off + 32);
        const shLink = data.readUInt32LE(off + 40);
        const shEntsize = data.readBigUInt64LE(off + 56) || BigInt(ELF64_SYM_SIZE);
        if (shLink >= eShnum || shOffset + shSize > BigInt(data.length)) {
          throw new Error(`Invalid SHT_DYNSYM section metadata in ${label}`);
        }
        const strOff = shoffNum + shLink * eShentsize;
        if (data.readUInt32LE(strOff + 4) !== SHT_STRTAB) {
          throw new Error(`SHT_DYNSYM sh_link does not point to SHT_STRTAB in ${label}`);
        }
        const strOffset = data.readBigUInt64LE(strOff + 24);
        const strSize = data.readBigUInt64LE(strOff + 32);
        if (strOffset + strSize > BigInt(data.length)) {
          throw new Error(`Linked SHT_STRTAB out of bounds in ${label}`);
        }
        const symCount = Number(shSize / shEntsize);
        return {
          source: "sht_dynsym",
          exports: readExportedSymbols(
            data,
            Number(shOffset),
            symCount,
            Number(shEntsize),
            Number(strOffset),
            Number(strOffset + strSize),
            label,
          ),
        };
      }
    }
  }

  // 2) Fallback to PT_DYNAMIC + DT_SYMTAB + DT_HASH / DT_GNU_HASH (stripped PH-only ELF64).
  const ePhoff = data.readBigUInt64LE(32);
  const ePhentsize = data.readUInt16LE(54);
  const ePhnum = data.readUInt16LE(56);
  const loads = [];
  let dynamicSeg = null;
  if (ePhnum > 0 && ePhentsize >= 56 && ePhoff + BigInt(ePhnum) * BigInt(ePhentsize) <= BigInt(data.length)) {
    const phoffNum = Number(ePhoff);
    for (let i = 0; i < ePhnum; i++) {
      const off = phoffNum + i * ePhentsize;
      const pType = data.readUInt32LE(off);
      const pOffset = data.readBigUInt64LE(off + 8);
      const pVaddr = data.readBigUInt64LE(off + 16);
      const pFilesz = data.readBigUInt64LE(off + 32);
      if (pType === PT_LOAD && pOffset + pFilesz <= BigInt(data.length)) {
        loads.push({ offset: pOffset, vaddr: pVaddr, filesz: pFilesz });
      } else if (pType === PT_DYNAMIC && pOffset + pFilesz <= BigInt(data.length)) {
        dynamicSeg = { offset: Number(pOffset), size: Number(pFilesz) };
      }
    }
  }

  if (dynamicSeg && dynamicSeg.size >= 16) {
    let symtabVaddr = null;
    let strtabVaddr = null;
    let strsz = null;
    let syment = ELF64_SYM_SIZE;
    let hashVaddr = null;
    let gnuHashVaddr = null;
    const limit = dynamicSeg.offset + dynamicSeg.size;
    for (let pos = dynamicSeg.offset; pos + 16 <= limit; pos += 16) {
      const dTag = data.readBigUInt64LE(pos);
      const dVal = data.readBigUInt64LE(pos + 8);
      if (dTag === DT_NULL) break;
      if (dTag === DT_SYMTAB) symtabVaddr = dVal;
      else if (dTag === DT_STRTAB) strtabVaddr = dVal;
      else if (dTag === DT_STRSZ) strsz = dVal;
      else if (dTag === DT_SYMENT) syment = Number(dVal);
      else if (dTag === DT_HASH) hashVaddr = dVal;
      else if (dTag === DT_GNU_HASH) gnuHashVaddr = dVal;
    }

    if (symtabVaddr !== null && strtabVaddr !== null) {
      const symMap = vaddrToFileOffset(loads, symtabVaddr);
      const strMap = vaddrToFileOffset(loads, strtabVaddr);
      if (symMap && strMap) {
        const strStart = Number(strMap.offset);
        const strEnd = strsz !== null ? Math.min(Number(strMap.segEnd), Number(strMap.offset + strsz)) : Number(strMap.segEnd);

        if (hashVaddr !== null) {
          const hashMap = vaddrToFileOffset(loads, hashVaddr);
          if (hashMap && Number(hashMap.offset) + 8 <= data.length) {
            const symCount = data.readUInt32LE(Number(hashMap.offset) + 4);
            return {
              source: "dt_hash",
              exports: readExportedSymbols(data, Number(symMap.offset), symCount, syment, strStart, strEnd, label),
            };
          }
        }

        if (gnuHashVaddr !== null) {
          const gMap = vaddrToFileOffset(loads, gnuHashVaddr);
          if (gMap && Number(gMap.offset) + 16 <= data.length) {
            const gOff = Number(gMap.offset);
            const nbuckets = data.readUInt32LE(gOff);
            const symoffset = data.readUInt32LE(gOff + 4);
            const bloomSize = data.readUInt32LE(gOff + 8);
            const bucketsOff = gOff + 16 + bloomSize * 8;
            const chainsOff = bucketsOff + nbuckets * 4;
            if (chainsOff <= data.length) {
              let maxBucket = 0;
              for (let b = 0; b < nbuckets; b++) {
                const idx = data.readUInt32LE(bucketsOff + b * 4);
                if (idx > maxBucket) maxBucket = idx;
              }
              let symCount = symoffset;
              if (maxBucket >= symoffset) {
                let idx = maxBucket;
                while (idx < 65536) {
                  const chainPos = chainsOff + (idx - symoffset) * 4;
                  if (chainPos + 4 > data.length) break;
                  const val = data.readUInt32LE(chainPos);
                  idx++;
                  if (val & 1) break;
                }
                symCount = idx;
              }
              return {
                source: "dt_gnu_hash",
                exports: readExportedSymbols(data, Number(symMap.offset), symCount, syment, strStart, strEnd, label),
              };
            }
          }
        }
      }
    }
  }

  return { source: null, exports: new Set() };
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

function isVirtualFsTarget(resolvedTarget) {
  return (
    resolvedTarget === "proc" ||
    resolvedTarget.startsWith("proc/") ||
    resolvedTarget === "sys" ||
    resolvedTarget.startsWith("sys/")
  );
}

function followSymlinkChain(entries, links, inputPath, maxDepth = 40) {
  const norm = normalizeArchivePath(inputPath, true);
  if (norm === ".") {
    return { entry: entries.get(".") ?? null, finalPath: "." };
  }
  const remaining = norm.split("/");
  const resolved = [];
  let symlinkHops = 0;

  while (remaining.length > 0) {
    const part = remaining.shift();
    if (!part || part === ".") continue;
    if (part === "..") {
      if (resolved.length > 0) resolved.pop();
      continue;
    }
    const candidate = resolved.length ? `${resolved.join("/")}/${part}` : part;
    if (!entries.has(candidate)) {
      const rest = [part];
      for (const rem of remaining) {
        if (!rem || rem === ".") continue;
        if (rem === "..") {
          if (rest.length > 0) rest.pop();
          else if (resolved.length > 0) resolved.pop();
        } else {
          rest.push(rem);
        }
      }
      const tailParts = [...resolved, ...rest];
      return { entry: null, finalPath: tailParts.length ? tailParts.join("/") : "." };
    }
    const entry = entries.get(candidate);
    if ((entry.mode & S_IFMT) === S_IFLNK) {
      if (++symlinkHops > maxDepth) {
        throw new Error(`Too many symlink levels resolving ${inputPath}`);
      }
      const link = links.get(candidate);
      if (!link) throw new Error(`Missing symlink metadata for ${candidate}`);
      const rawTarget = link.rawTarget;
      if (rawTarget.startsWith("/")) {
        resolved.length = 0;
      }
      const targetParts = rawTarget.split("/").filter((p) => p.length > 0);
      remaining.unshift(...targetParts);
      continue;
    }
    resolved.push(part);
  }

  const finalPath = resolved.length ? resolved.join("/") : ".";
  return { entry: entries.get(finalPath) ?? null, finalPath };
}

export function readLdSoConfSearchPaths(entries, links, confPath = "etc/ld.so.conf") {
  const dirs = [];
  const seenDirs = new Set();
  const seenFiles = new Set();

  const addDir = (rawDir) => {
    const trimmed = rawDir.trim();
    if (!trimmed) return;
    let cleaned = trimmed;
    while (cleaned.startsWith("/")) cleaned = cleaned.slice(1);
    cleaned = cleaned.replace(/\/+/g, "/").replace(/\/$/, "");
    if (!cleaned || cleaned === "." || cleaned.split("/").some((p) => p === "..")) return;
    if (!seenDirs.has(cleaned)) {
      seenDirs.add(cleaned);
      dirs.push(cleaned);
    }
  };

  const parseFile = (relPath) => {
    if (seenFiles.has(relPath)) return;
    seenFiles.add(relPath);
    let entry = null;
    try {
      entry = resolveVfsPath(entries, links, relPath);
    } catch {
      return;
    }
    if (!entry || (entry.mode & S_IFMT) !== S_IFREG) return;
    const text = entry.data.toString("utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, "").trim();
      if (!line) continue;
      if (/^include\s+/.test(line)) {
        const patternRaw = line.replace(/^include\s+/, "").trim();
        let pattern = patternRaw;
        while (pattern.startsWith("/")) pattern = pattern.slice(1);
        const slash = pattern.lastIndexOf("/");
        const dirPrefix = slash < 0 ? "" : pattern.slice(0, slash + 1);
        const fileGlob = slash < 0 ? pattern : pattern.slice(slash + 1);
        if (fileGlob.includes("*")) {
          const regex = new RegExp(
            `^${fileGlob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")}$`,
          );
          const matched = [...entries.keys()]
            .filter((k) => {
              if (!k.startsWith(dirPrefix)) return false;
              const rest = k.slice(dirPrefix.length);
              return !rest.includes("/") && regex.test(rest);
            })
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
          for (const m of matched) parseFile(m);
        } else {
          parseFile(pattern);
        }
      } else {
        addDir(line);
      }
    }
  };

  parseFile(confPath);
  return dirs;
}

export function resolveVfsPath(entries, links, inputPath, maxDepth = 40) {
  return followSymlinkChain(entries, links, inputPath, maxDepth).entry;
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
    requiredLibzSymbols = DEFAULT_REQUIRED_LIBZ_SYMBOLS,
    useLdSoConf = false,
    requireLibz = false,
    scanAllElfs = true,
    strictSymlinks = true,
    forbidArm64Substitution = true,
    forbidWafexOrFex = true,
  } = options;

  const { entries, links } = parsed;
  const effectiveSearchPaths = [...defaultLibrarySearchPaths];
  const ldSoConfPaths = useLdSoConf ? readLdSoConfSearchPaths(entries, links) : [];
  for (const dir of ldSoConfPaths) {
    if (!effectiveSearchPaths.includes(dir)) effectiveSearchPaths.push(dir);
  }
  const allowedInterpSet = new Set(allowedInterpreters);
  const errors = [];
  const rejectedEntries = [];
  const wrongArchEntries = [];
  const missingRequired = [];
  const missingNeeded = [];
  const symlinkErrors = [];
  const virtualSymlinks = [];
  const interpreters = new Set();
  const parsedElfs = new Map();

  let emX8664Count = 0;
  let staticCount = 0;
  let dynamicCount = 0;
  let scriptCount = 0;
  let libzPath = null;
  let libcPath = null;
  let alpineRelease = null;
  let debianVersion = null;

  const releaseEntry = entries.get("etc/alpine-release");
  if (releaseEntry && (releaseEntry.mode & S_IFMT) === S_IFREG) {
    alpineRelease = releaseEntry.data.toString("utf8").trim();
    if (expectedAlpineRelease && alpineRelease !== expectedAlpineRelease) {
      errors.push(`Alpine release mismatch: got '${alpineRelease}', expected '${expectedAlpineRelease}'`);
    }
  } else if (expectedAlpineRelease) {
    errors.push(`Missing /etc/alpine-release (expected '${expectedAlpineRelease}')`);
  }

  const debianEntry = entries.get("etc/debian_version");
  if (debianEntry && (debianEntry.mode & S_IFMT) === S_IFREG) {
    debianVersion = debianEntry.data.toString("utf8").trim();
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
        const { entry: target, finalPath } = followSymlinkChain(entries, links, name);
        if (!target) {
          if (isVirtualFsTarget(finalPath)) {
            virtualSymlinks.push({ path: `/${name}`, target: `/${finalPath}` });
          } else {
            symlinkErrors.push({ path: name, reason: "dangling symlink" });
            errors.push(`Dangling symlink: /${name}`);
          }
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
    const searchPaths = expandSearchPaths(info.runpath || info.rpath, originDir, effectiveSearchPaths);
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

  let libzEntry = null;
  for (const libDir of effectiveSearchPaths) {
    if (!libzEntry && expectedLibzSoname) {
      try {
        const z = resolveVfsPath(entries, links, `${libDir}/${expectedLibzSoname}`);
        if (z && (z.mode & S_IFMT) === S_IFREG && isElfBuffer(z.data)) {
          libzEntry = z;
          libzPath = `/${z.name}`;
        }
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

  let libz = {
    present: false,
    path: null,
    soname: null,
    sha256: null,
    bytes: null,
    requiredSymbols: [...requiredLibzSymbols],
    verifiedSymbols: [],
    missingSymbols: [...requiredLibzSymbols],
    exportTableSource: null,
  };

  if (libzEntry) {
    let libzSoname = null;
    try {
      const zInfo = parseElf64(libzEntry.data, `/${libzEntry.name}`);
      libzSoname = zInfo.soname;
    } catch {
      // Reported below during scanAllElfs / inspectElfEntry.
    }
    let exportInfo = { source: null, exports: new Set() };
    try {
      exportInfo = parseElf64Exports(libzEntry.data, `/${libzEntry.name}`);
    } catch (err) {
      if (requireLibz) {
        errors.push(`Failed to parse dynamic symbol exports of /${libzEntry.name}: ${err.message}`);
      }
    }
    const verifiedSymbols = requiredLibzSymbols.filter((sym) => exportInfo.exports.has(sym));
    const missingSymbols = requiredLibzSymbols.filter((sym) => !exportInfo.exports.has(sym));
    libz = {
      present: true,
      path: libzPath,
      soname: libzSoname,
      sha256: sha256Hex(libzEntry.data),
      bytes: libzEntry.data.length,
      requiredSymbols: [...requiredLibzSymbols],
      verifiedSymbols,
      missingSymbols,
      exportTableSource: exportInfo.source,
    };
    if (requireLibz) {
      if (libzSoname !== null && expectedLibzSoname && libzSoname !== expectedLibzSoname) {
        errors.push(`libz SONAME mismatch in ${libzPath}: got '${libzSoname}', expected '${expectedLibzSoname}'`);
      }
      if (exportInfo.source === null) {
        errors.push(`Missing dynamic symbol table (SHT_DYNSYM/DT_HASH/DT_GNU_HASH) in ${libzPath}`);
      } else if (missingSymbols.length > 0) {
        errors.push(`libz (${libzPath}) missing required zlib exports: ${missingSymbols.join(", ")}`);
      }
    }
  } else if (requireLibz) {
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
    debianVersion,
    ldSoConfSearchPaths: ldSoConfPaths,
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
    libz,
    missingRequired,
    missingNeeded,
    wrongArchEntries,
    rejectedEntries,
    symlinkErrors,
    virtualSymlinks,
    errors,
  };
}

export function loadDefaultManifest(manifestPath) {
  return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
}
