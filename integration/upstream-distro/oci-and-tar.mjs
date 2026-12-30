// SPDX-License-Identifier: MIT
import fsp from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import {
  isGzipBuffer,
  loadArchiveOrDirectory,
  normalizeArchivePath,
  normalizeSymlinkJoin,
  sha256Hex,
} from "./elf-and-cpio.mjs";

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function readAscii(buf, start, len) {
  let end = start;
  const limit = Math.min(start + len, buf.length);
  while (end < limit && buf[end] !== 0) end++;
  return utf8.decode(buf.subarray(start, end));
}

function readOctal(buf, start, len) {
  const s = readAscii(buf, start, len).trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) {
    throw new Error(`Invalid TAR octal field: ${JSON.stringify(s)}`);
  }
  const value = Number.parseInt(s, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`TAR octal field out of range: ${JSON.stringify(s)}`);
  }
  return value;
}

function isZeroBlock(buf, offset) {
  const end = offset + 512;
  for (let i = offset; i < end; i++) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

export function parsePaxRecords(data) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const out = {};
  let pos = 0;
  while (pos < bytes.length) {
    const sp = bytes.indexOf(0x20, pos);
    if (sp < 0) {
      throw new Error("Invalid PAX extended header: missing space delimiter");
    }
    const lenStr = bytes.subarray(pos, sp).toString("ascii");
    if (!/^[0-9]+$/.test(lenStr)) {
      throw new Error(`Invalid PAX extended header length: ${JSON.stringify(lenStr)}`);
    }
    const len = Number.parseInt(lenStr, 10);
    if (!Number.isSafeInteger(len) || len <= sp - pos + 2 || pos + len > bytes.length) {
      throw new Error("Invalid PAX extended header length");
    }
    const end = pos + len;
    if (bytes[end - 1] !== 0x0a) {
      throw new Error("Invalid PAX extended header: missing trailing newline");
    }
    const recordBytes = bytes.subarray(sp + 1, end - 1);
    const eq = recordBytes.indexOf(0x3d);
    if (eq > 0) {
      const key = utf8.decode(recordBytes.subarray(0, eq));
      const valBytes = recordBytes.subarray(eq + 1);
      if (key === "path" || key === "linkpath" || key === "size") {
        out[key] = utf8.decode(valBytes);
      } else {
        out[key] = valBytes.toString("utf8");
      }
    }
    pos = end;
  }
  return out;
}

function normalizeTarPath(raw) {
  if (typeof raw !== "string") throw new Error("Invalid TAR path");
  let cleaned = raw;
  while (cleaned.startsWith("./")) cleaned = cleaned.slice(2);
  while (cleaned.startsWith("/")) cleaned = cleaned.slice(1);
  while (cleaned.endsWith("/")) cleaned = cleaned.slice(0, -1);
  if (!cleaned || cleaned === ".") return ".";
  if (/[\\\x00-\x1f\x7f]/.test(cleaned)) {
    throw new Error(`Unsafe TAR path: ${JSON.stringify(raw)}`);
  }
  const parts = cleaned.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) {
    throw new Error(`Unsafe TAR path traversal: ${JSON.stringify(raw)}`);
  }
  return parts.join("/");
}

function ensureParentDirs(entries, normPath) {
  if (!entries.has(".")) {
    entries.set(".", {
      name: ".",
      mode: S_IFDIR | 0o755,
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
  }
  if (normPath === ".") return;
  const parts = normPath.split("/");
  let current = "";
  for (let i = 0; i < parts.length - 1; i++) {
    current = current ? `${current}/${parts[i]}` : parts[i];
    if (!entries.has(current)) {
      entries.set(current, {
        name: current,
        mode: S_IFDIR | 0o755,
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
    }
  }
}

function deleteSubtree(entries, links, targetPath) {
  let removed = 0;
  if (targetPath === ".") {
    for (const key of [...entries.keys()]) {
      if (key === ".") continue;
      entries.delete(key);
      links.delete(key);
      removed++;
    }
    return removed;
  }
  const prefix = `${targetPath}/`;
  for (const key of [...entries.keys()]) {
    if (key === targetPath || key.startsWith(prefix)) {
      entries.delete(key);
      links.delete(key);
      removed++;
    }
  }
  return removed;
}

function maybeGunzip(rawBytes) {
  const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  if (isGzipBuffer(buf)) {
    return { bytes: gunzipSync(buf), compressed: true };
  }
  return { bytes: buf, compressed: false };
}

export function extractTarLayerInto(rawBytes, targetEntries, targetLinks, { allowReplace = true } = {}) {
  const { bytes: tarBytes, compressed } = maybeGunzip(rawBytes);
  let offset = 0;
  let filesExtracted = 0;
  let whiteoutsApplied = 0;
  let hardlinksResolved = 0;
  let nextPax = null;
  let nextGnuLongName = null;
  let nextGnuLongLink = null;

  ensureParentDirs(targetEntries, ".");

  while (offset + 512 <= tarBytes.length) {
    if (isZeroBlock(tarBytes, offset)) break;

    const rawName = readAscii(tarBytes, offset, 100);
    const modeBits = readOctal(tarBytes, offset + 100, 8) & 0o7777;
    let size = readOctal(tarBytes, offset + 124, 12);
    const typeFlag = String.fromCharCode(tarBytes[offset + 156] || 0);
    let linkName = readAscii(tarBytes, offset + 157, 100);
    const prefix = readAscii(tarBytes, offset + 345, 155);
    offset += 512;

    if (nextPax?.size) {
      const paxSize = Number.parseInt(nextPax.size, 10);
      if (!Number.isSafeInteger(paxSize) || paxSize < 0) {
        throw new Error(`Invalid PAX size: ${nextPax.size}`);
      }
      size = paxSize;
    }

    const dataEnd = offset + size;
    if (dataEnd > tarBytes.length) {
      throw new Error(`Truncated TAR entry: ${rawName}`);
    }
    const payload = Buffer.from(tarBytes.subarray(offset, dataEnd));
    offset += Math.ceil(size / 512) * 512;

    if (typeFlag === "x") {
      nextPax = parsePaxRecords(payload);
      continue;
    }
    if (typeFlag === "g") {
      // Global PAX headers ignored for file entries.
      continue;
    }
    if (typeFlag === "L") {
      nextGnuLongName = utf8.decode(payload).replace(/\0+$/, "");
      continue;
    }
    if (typeFlag === "K") {
      nextGnuLongLink = utf8.decode(payload).replace(/\0+$/, "");
      continue;
    }

    const fullName = nextPax?.path ?? nextGnuLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    if (nextPax?.linkpath) linkName = nextPax.linkpath;
    else if (nextGnuLongLink) linkName = nextGnuLongLink;
    nextPax = null;
    nextGnuLongName = null;
    nextGnuLongLink = null;

    const norm = normalizeTarPath(fullName);
    if (norm === ".") continue;

    const slash = norm.lastIndexOf("/");
    const base = slash < 0 ? norm : norm.slice(slash + 1);
    const parentDir = slash < 0 ? "." : norm.slice(0, slash);

    // Handle OCI whiteouts.
    if (base === ".wh..wh..opq") {
      if (parentDir !== ".") ensureParentDirs(targetEntries, `${parentDir}/_`);
      if (parentDir === ".") {
        deleteSubtree(targetEntries, targetLinks, ".");
      } else {
        const prefixDir = `${parentDir}/`;
        for (const key of [...targetEntries.keys()]) {
          if (key.startsWith(prefixDir)) {
            targetEntries.delete(key);
            targetLinks.delete(key);
          }
        }
        if (!targetEntries.has(parentDir)) {
          targetEntries.set(parentDir, {
            name: parentDir,
            mode: S_IFDIR | 0o755,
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
        }
      }
      whiteoutsApplied++;
      continue;
    }
    if (base.startsWith(".wh..wh.")) {
      // Ignore AUFS control metadata markers (.wh..wh.aufs, .wh..wh.plnk, etc.).
      continue;
    }
    if (base.startsWith(".wh.")) {
      const targetName = base.slice(4);
      if (!targetName || targetName === "." || targetName === ".." || targetName.includes("/")) {
        throw new Error(`Invalid OCI whiteout target: ${norm}`);
      }
      const targetPath = parentDir === "." ? targetName : `${parentDir}/${targetName}`;
      deleteSubtree(targetEntries, targetLinks, targetPath);
      whiteoutsApplied++;
      continue;
    }

    ensureParentDirs(targetEntries, norm);

    const existing = targetEntries.get(norm);
    if (existing && !allowReplace) {
      const bothDirs = typeFlag === "5" && (existing.mode & S_IFMT) === S_IFDIR;
      if (!bothDirs) {
        throw new Error(`TAR overlay collision: /${norm} already exists`);
      }
    }

    if (typeFlag === "5") {
      targetEntries.set(norm, {
        name: norm,
        mode: S_IFDIR | (modeBits || 0o755),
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
      targetLinks.delete(norm);
      filesExtracted++;
    } else if (typeFlag === "2") {
      const parent = parentDir === "." ? "" : parentDir;
      const resolvedTarget = normalizeSymlinkJoin(parent, linkName);
      const data = Buffer.from(linkName, "utf8");
      targetEntries.set(norm, {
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
      targetLinks.set(norm, { rawTarget: linkName, resolvedTarget });
      filesExtracted++;
    } else if (typeFlag === "1") {
      const normTarget = normalizeArchivePath(linkName, false);
      const target = targetEntries.get(normTarget);
      if (!target) {
        throw new Error(`Unresolved TAR hardlink target: /${norm} -> /${normTarget}`);
      }
      targetEntries.set(norm, {
        ...target,
        name: norm,
        data: Buffer.from(target.data),
      });
      if (targetLinks.has(normTarget)) {
        targetLinks.set(norm, { ...targetLinks.get(normTarget) });
      } else {
        targetLinks.delete(norm);
      }
      hardlinksResolved++;
      filesExtracted++;
    } else if (typeFlag === "0" || typeFlag === "\0") {
      targetEntries.set(norm, {
        name: norm,
        mode: S_IFREG | (modeBits || 0o644),
        type: S_IFREG,
        uid: 0,
        gid: 0,
        nlink: 1,
        mtime: 0,
        size: payload.length,
        devmajor: 0,
        devminor: 0,
        rdevmajor: 0,
        rdevminor: 0,
        data: payload,
      });
      targetLinks.delete(norm);
      filesExtracted++;
    }
  }

  return { filesExtracted, whiteoutsApplied, hardlinksResolved, compressed };
}

function verifySha256Digest(bytes, expectedDigest, what) {
  const match = /^sha256:([0-9a-fA-F]{64})$/.exec(expectedDigest ?? "");
  if (!match) {
    throw new Error(`Unsupported or missing OCI ${what} digest: ${String(expectedDigest)}`);
  }
  const actualHex = sha256Hex(bytes);
  if (actualHex !== match[1].toLowerCase()) {
    throw new Error(`OCI ${what} digest mismatch: expected ${expectedDigest}, got sha256:${actualHex}`);
  }
  return `sha256:${actualHex}`;
}

function blobRelPathFromDigest(digest) {
  const match = /^sha256:([0-9a-fA-F]{64})$/.exec(digest ?? "");
  if (!match) {
    throw new Error(`Unsupported OCI blob digest: ${String(digest)}`);
  }
  return `blobs/sha256/${match[1].toLowerCase()}`;
}

function selectStrictOciManifestDescriptor(index, { requiredOs = "linux", requiredArch = "amd64" } = {}) {
  if (!index || !Array.isArray(index.manifests) || index.manifests.length === 0) {
    throw new Error("OCI index.json contains no manifests");
  }
  const exact = index.manifests.find(
    (m) => m.platform?.os === requiredOs && m.platform?.architecture === requiredArch,
  );
  if (exact) return exact;
  if (index.manifests.length === 1 && !index.manifests[0].platform) {
    // Single-platform index without platform annotation; config check enforces OS/arch strictly.
    return index.manifests[0];
  }
  const available = index.manifests
    .map((m) => `${m.platform?.os ?? "?"}/${m.platform?.architecture ?? "?"}`)
    .join(", ");
  throw new Error(
    `OCI index has no ${requiredOs}/${requiredArch} manifest (refusing silent fallback; available: ${available})`,
  );
}

async function assembleFromOciBlobReader(
  readFileByRelPath,
  layoutFormat,
  {
    requiredOs = "linux",
    requiredArch = "amd64",
    targetEntries = null,
    targetLinks = null,
  } = {},
) {
  const layoutBytes = await readFileByRelPath("oci-layout");
  if (!layoutBytes) {
    throw new Error(`Missing oci-layout in ${layoutFormat}`);
  }
  const layout = JSON.parse(utf8.decode(layoutBytes));
  if (layout?.imageLayoutVersion !== "1.0.0") {
    throw new Error(`Unsupported oci-layout imageLayoutVersion: ${String(layout?.imageLayoutVersion)}`);
  }

  const indexBytes = await readFileByRelPath("index.json");
  if (!indexBytes) {
    throw new Error(`Missing index.json in ${layoutFormat}`);
  }
  const indexDigest = `sha256:${sha256Hex(indexBytes)}`;
  const index = JSON.parse(utf8.decode(indexBytes));
  const selectedDesc = selectStrictOciManifestDescriptor(index, { requiredOs, requiredArch });

  const manifestRel = blobRelPathFromDigest(selectedDesc.digest);
  const manifestBytes = await readFileByRelPath(manifestRel);
  if (!manifestBytes) throw new Error(`Missing OCI manifest blob: ${manifestRel}`);
  const manifestDigest = verifySha256Digest(manifestBytes, selectedDesc.digest, "manifest");
  const manifest = JSON.parse(utf8.decode(manifestBytes));
  if (!manifest || !manifest.config || !Array.isArray(manifest.layers)) {
    throw new Error("Invalid OCI image manifest");
  }

  const configRel = blobRelPathFromDigest(manifest.config.digest);
  const configBytes = await readFileByRelPath(configRel);
  if (!configBytes) throw new Error(`Missing OCI config blob: ${configRel}`);
  const configDigest = verifySha256Digest(configBytes, manifest.config.digest, "config");
  const config = JSON.parse(utf8.decode(configBytes));

  if (config?.os !== requiredOs) {
    throw new Error(`OCI image config os mismatch: got '${String(config?.os)}', expected '${requiredOs}'`);
  }
  if (config?.architecture !== requiredArch) {
    throw new Error(
      `OCI image config architecture mismatch: got '${String(config?.architecture)}', expected '${requiredArch}' (no silent arm64 substitution)`,
    );
  }

  const entries = targetEntries ?? new Map();
  const links = targetLinks ?? new Map();
  ensureParentDirs(entries, ".");

  const layerProvenance = [];
  let totalWhiteoutsApplied = 0;

  for (const layerDesc of manifest.layers) {
    const layerRel = blobRelPathFromDigest(layerDesc.digest);
    const layerBytes = await readFileByRelPath(layerRel);
    if (!layerBytes) throw new Error(`Missing OCI layer blob: ${layerRel}`);
    const layerDigest = verifySha256Digest(layerBytes, layerDesc.digest, "layer");
    const stats = extractTarLayerInto(layerBytes, entries, links, { allowReplace: true });
    totalWhiteoutsApplied += stats.whiteoutsApplied;
    layerProvenance.push({
      digest: layerDigest,
      mediaType: layerDesc.mediaType ?? null,
      size: layerBytes.length,
      filesExtracted: stats.filesExtracted,
      whiteoutsApplied: stats.whiteoutsApplied,
      hardlinksResolved: stats.hardlinksResolved,
    });
  }

  return {
    entries,
    links,
    format: layoutFormat,
    ociProvenance: {
      layoutFormat,
      indexDigest,
      manifestDigest,
      configDigest,
      os: config.os,
      architecture: config.architecture,
      layers: layerProvenance,
      totalWhiteoutsApplied,
    },
  };
}

export async function isOciLayoutDirectory(dirPath) {
  try {
    const st = await fsp.stat(dirPath);
    if (!st.isDirectory()) return false;
    await fsp.access(path.join(dirPath, "oci-layout"));
    await fsp.access(path.join(dirPath, "index.json"));
    return true;
  } catch {
    return false;
  }
}

export function isTarPath(filePath) {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".tar") || lower.endsWith(".tar.gz") || lower.endsWith(".tgz");
}

export async function loadOciLayoutDirectory(dirPath, opts = {}) {
  const realRoot = await fsp.realpath(dirPath);
  return assembleFromOciBlobReader(
    async (rel) => {
      const full = path.resolve(realRoot, rel);
      if (!full.startsWith(realRoot + path.sep)) {
        throw new Error(`OCI path escapes layout directory: ${rel}`);
      }
      try {
        return await fsp.readFile(full);
      } catch (err) {
        if (err && err.code === "ENOENT") return null;
        throw err;
      }
    },
    "oci-layout-dir",
    opts,
  );
}

export async function loadTarOrOciArchive(filePath, opts = {}) {
  const rawBytes = await fsp.readFile(filePath);
  const archiveSha256 = sha256Hex(rawBytes);

  const tarEntries = new Map();
  const tarLinks = new Map();
  const tarStats = extractTarLayerInto(rawBytes, tarEntries, tarLinks, { allowReplace: true });

  const isOciTar = tarEntries.has("oci-layout") && tarEntries.has("index.json");
  if (isOciTar) {
    const result = await assembleFromOciBlobReader(
      async (rel) => {
        const entry = tarEntries.get(rel);
        if (!entry || (entry.mode & S_IFMT) !== S_IFREG) return null;
        return entry.data;
      },
      tarStats.compressed ? "oci-archive-tar.gz" : "oci-archive-tar",
      opts,
    );
    return { ...result, sha256: archiveSha256 };
  }

  if (opts.requireOci) {
    throw new Error(`Input ${filePath} is not a valid OCI archive (missing oci-layout/index.json)`);
  }

  // Plain tar/tar.gz rootfs or overlay layer.
  return {
    entries: tarEntries,
    links: tarLinks,
    format: tarStats.compressed ? "tar.gz" : "tar",
    sha256: archiveSha256,
    tarStats,
    rawTarBytes: rawBytes,
  };
}

export async function loadStagingInput(inputPath, opts = {}) {
  const st = await fsp.stat(inputPath);
  if (st.isDirectory()) {
    if (await isOciLayoutDirectory(inputPath)) {
      return loadOciLayoutDirectory(inputPath, opts);
    }
    if (opts.requireOci) {
      throw new Error(`Directory ${inputPath} is not an OCI layout (missing oci-layout/index.json)`);
    }
    return loadArchiveOrDirectory(inputPath);
  }
  if (isTarPath(inputPath)) {
    return loadTarOrOciArchive(inputPath, opts);
  }
  if (opts.requireOci) {
    throw new Error(`Input ${inputPath} is not an OCI layout directory or .tar/.tar.gz archive`);
  }
  return loadArchiveOrDirectory(inputPath);
}
