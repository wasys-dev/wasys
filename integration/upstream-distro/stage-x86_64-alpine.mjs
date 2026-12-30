#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_ALLOWED_INTERPRETERS,
  DEFAULT_LIB_SEARCH_PATHS,
  DEFAULT_REQUIRED_ENTRIES,
  DEFAULT_REQUIRED_LIBZ_SYMBOLS,
  loadDefaultManifest,
  sha256Hex,
  verifyX8664Archive,
  writeReproducibleNewcCpio,
} from "./elf-and-cpio.mjs";
import { extractTarLayerInto, loadStagingInput } from "./oci-and-tar.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MANIFEST = path.join(__dirname, "manifest.json");
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFCHR = 0o020000;

function injectBootScaffold(entries, links) {
  const ensureDir = (name, mode = 0o040755) => {
    if (!entries.has(name)) {
      entries.set(name, {
        name,
        mode,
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
  };
  const ensureChr = (name, perm, rdevmajor, rdevminor) => {
    if (!entries.has(name)) {
      entries.set(name, {
        name,
        mode: S_IFCHR | perm,
        type: S_IFCHR,
        uid: 0,
        gid: 0,
        nlink: 1,
        mtime: 0,
        size: 0,
        devmajor: 0,
        devminor: 0,
        rdevmajor,
        rdevminor,
        data: Buffer.alloc(0),
      });
      links.delete(name);
    }
  };
  ensureDir(".");
  ensureDir("dev");
  ensureDir("proc");
  ensureDir("sys");
  ensureDir("tmp", 0o041777);
  ensureChr("dev/console", 0o600, 5, 1);
  ensureChr("dev/null", 0o666, 1, 3);
}

function mergeLayer(targetEntries, targetLinks, layer, { allowReplace = false, layerLabel = "overlay" } = {}) {
  const ordered = [...layer.entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of ordered) {
    const entry = layer.entries.get(name);
    if (name === "." && targetEntries.has(".")) continue;
    const existing = targetEntries.get(name);
    if (existing) {
      const existingIsDir = (existing.mode & S_IFMT) === S_IFDIR;
      const incomingIsDir = (entry.mode & S_IFMT) === S_IFDIR;
      if (existingIsDir && incomingIsDir) continue;
      if (!allowReplace) {
        throw new Error(`Overlay collision in ${layerLabel}: /${name} already exists`);
      }
      targetLinks.delete(name);
    }
    targetEntries.set(name, entry);
    if (layer.links.has(name)) {
      targetLinks.set(name, layer.links.get(name));
    }
  }
}

export async function stageX8664Alpine({
  baseRootfs,
  overlays = [],
  outputCpio,
  outputProvenance = null,
  manifestPath = DEFAULT_MANIFEST,
  gzip = false,
  requiredEntries = [],
  requireLibz = false,
  expectedAlpineRelease = null,
  allowOverlayReplace = false,
  requireOci = false,
  addDevConsole = false,
}) {
  if (!baseRootfs || !outputCpio) {
    throw new Error("stageX8664Alpine requires baseRootfs and outputCpio");
  }

  const manifestRaw = await fsp.readFile(manifestPath);
  const manifest = loadDefaultManifest(manifestPath);
  const policy = manifest.loaderPolicy ?? {};
  const ociOpts = {
    requiredOs: manifest.distro?.requiredOciOs ?? "linux",
    requiredArch: manifest.distro?.requiredOciArchitecture ?? "amd64",
  };

  const pkgRef = manifest.distro?.packageInventoryRef;
  let alpinePackagesSha256 = null;
  if (pkgRef) {
    const pkgPath = path.resolve(path.dirname(manifestPath), pkgRef);
    const pkgRaw = await fsp.readFile(pkgPath);
    alpinePackagesSha256 = sha256Hex(pkgRaw);
  }

  const base = await loadStagingInput(baseRootfs, { ...ociOpts, requireOci });
  const entries = new Map(base.entries);
  const links = new Map(base.links);
  const overlayDigests = [];

  for (const overlayPath of overlays) {
    const layer = await loadStagingInput(overlayPath, ociOpts);
    let whiteoutsApplied = 0;
    if (layer.rawTarBytes && !layer.ociProvenance) {
      // Plain tar/tar.gz layer: replay directly onto merged entries/links so OCI .wh.* whiteouts apply in order.
      const stats = extractTarLayerInto(layer.rawTarBytes, entries, links, {
        allowReplace: allowOverlayReplace,
      });
      whiteoutsApplied = stats.whiteoutsApplied;
    } else {
      mergeLayer(entries, links, layer, {
        allowReplace: allowOverlayReplace,
        layerLabel: path.basename(overlayPath),
      });
      whiteoutsApplied = layer.ociProvenance?.totalWhiteoutsApplied ?? 0;
    }
    overlayDigests.push({
      path: overlayPath,
      format: layer.format,
      sha256: layer.sha256 ?? null,
      entryCount: layer.entries.size,
      whiteoutsApplied,
      ociProvenance: layer.ociProvenance ?? null,
    });
  }

  if (addDevConsole) {
    injectBootScaffold(entries, links);
  }

  const allRequired = [
    ...(manifest.requiredEntries ?? DEFAULT_REQUIRED_ENTRIES),
    ...requiredEntries,
  ];
  const defaultAlpineRel = manifest.distro?.name === "alpine" ? manifest.distro?.version ?? null : null;
  const proof = verifyX8664Archive(
    { entries, links, format: gzip ? "newc.gz" : "newc" },
    {
      allowedInterpreters: policy.allowedInterpreters ?? DEFAULT_ALLOWED_INTERPRETERS,
      defaultLibrarySearchPaths: policy.defaultLibrarySearchPaths ?? DEFAULT_LIB_SEARCH_PATHS,
      requiredEntries: [...new Set(allRequired)],
      expectedAlpineRelease: expectedAlpineRelease ?? defaultAlpineRel,
      expectedLibzSoname: policy.expectedLibzSoname ?? "libz.so.1",
      expectedLibcSoname: policy.expectedLibcSoname ?? "libc.musl-x86_64.so.1",
      requiredLibzSymbols: policy.requiredLibzSymbols ?? DEFAULT_REQUIRED_LIBZ_SYMBOLS,
      useLdSoConf: policy.useLdSoConf ?? false,
      requireLibz,
      scanAllElfs: policy.scanAllElfs ?? true,
      strictSymlinks: policy.strictSymlinks ?? true,
      forbidArm64Substitution: policy.forbidArm64Substitution ?? true,
      forbidWafexOrFex: policy.forbidWafexOrFex ?? true,
    },
  );

  if (!proof.ok) {
    const detail = proof.errors.slice(0, 10).join("\n  - ");
    throw new Error(`x86_64 loader/ISA proof failed (${proof.errors.length} error(s)):\n  - ${detail}`);
  }

  const archiveBytes = writeReproducibleNewcCpio(entries, { gzip });
  const outputSha256 = sha256Hex(archiveBytes);

  await fsp.mkdir(path.dirname(outputCpio), { recursive: true });
  await fsp.writeFile(outputCpio, archiveBytes);

  const provenance = {
    schemaVersion: 2,
    arch: "x86_64",
    targetKernel: manifest.targetKernel,
    distro: manifest.distro,
    manifestSha256: sha256Hex(manifestRaw),
    alpinePackagesSha256,
    baseRootfs: {
      path: baseRootfs,
      format: base.format,
      sha256: base.sha256 ?? null,
      entryCount: base.entries.size,
      ociProvenance: base.ociProvenance ?? null,
    },
    overlays: overlayDigests,
    libz: proof.libz,
    output: {
      path: outputCpio,
      format: gzip ? "newc.gz" : "newc",
      bytes: archiveBytes.length,
      sha256: outputSha256,
    },
    loaderProof: proof,
  };

  if (outputProvenance) {
    await fsp.mkdir(path.dirname(outputProvenance), { recursive: true });
    await fsp.writeFile(outputProvenance, `${JSON.stringify(provenance, null, 2)}\n`, "utf8");
  }

  return provenance;
}

function parseArgs(argv) {
  const opts = {
    baseRootfs: null,
    overlays: [],
    outputCpio: null,
    outputProvenance: null,
    manifestPath: DEFAULT_MANIFEST,
    gzip: false,
    requiredEntries: [],
    requireLibz: false,
    expectedAlpineRelease: null,
    allowOverlayReplace: false,
    requireOci: false,
    addDevConsole: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base" && i + 1 < argv.length) opts.baseRootfs = argv[++i];
    else if (arg === "--overlay" && i + 1 < argv.length) opts.overlays.push(argv[++i]);
    else if (arg === "--out" && i + 1 < argv.length) opts.outputCpio = argv[++i];
    else if (arg === "--provenance" && i + 1 < argv.length) opts.outputProvenance = argv[++i];
    else if (arg === "--manifest" && i + 1 < argv.length) opts.manifestPath = argv[++i];
    else if (arg === "--require" && i + 1 < argv.length) opts.requiredEntries.push(argv[++i]);
    else if (arg === "--alpine-release" && i + 1 < argv.length) opts.expectedAlpineRelease = argv[++i];
    else if (arg === "--gzip") opts.gzip = true;
    else if (arg === "--require-libz") opts.requireLibz = true;
    else if (arg === "--require-oci") opts.requireOci = true;
    else if (arg === "--add-dev-console") opts.addDevConsole = true;
    else if (arg === "--allow-overlay-replace") opts.allowOverlayReplace = true;
    else throw new Error(`Unknown or incomplete argument: ${arg}`);
  }
  if (!opts.baseRootfs || !opts.outputCpio) {
    throw new Error(
      "Usage: stage-x86_64-alpine.mjs --base <dir|cpio|tar|oci-dir|oci-tar> --out <out.cpio> [--overlay <dir|cpio|tar|oci>] [--provenance <file.json>] [--require /path] [--require-libz] [--require-oci] [--add-dev-console] [--gzip] [--allow-overlay-replace]",
    );
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 2;
  }
  if (opts) {
    stageX8664Alpine(opts).then(
      (provenance) => {
        process.stdout.write(`${JSON.stringify(provenance, null, 2)}\n`);
      },
      (err) => {
        process.stderr.write(`${err.stack ?? err.message}\n`);
        process.exitCode = 1;
      },
    );
  }
}
