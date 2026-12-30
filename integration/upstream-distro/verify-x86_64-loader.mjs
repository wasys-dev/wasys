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
  verifyX8664Archive,
} from "./elf-and-cpio.mjs";
import { loadStagingInput } from "./oci-and-tar.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MANIFEST = path.join(__dirname, "manifest.json");

function parseArgs(argv) {
  const opts = {
    input: null,
    manifest: DEFAULT_MANIFEST,
    required: [],
    requireLibz: false,
    alpineRelease: null,
    scanAllElfs: true,
    out: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--require" && i + 1 < argv.length) {
      opts.required.push(argv[++i]);
    } else if (arg === "--manifest" && i + 1 < argv.length) {
      opts.manifest = argv[++i];
    } else if (arg === "--alpine-release" && i + 1 < argv.length) {
      opts.alpineRelease = argv[++i];
    } else if (arg === "--out" && i + 1 < argv.length) {
      opts.out = argv[++i];
    } else if (arg === "--require-libz") {
      opts.requireLibz = true;
    } else if (arg === "--no-scan-all") {
      opts.scanAllElfs = false;
    } else if (arg === "--json") {
      // JSON is always emitted; accepted for CLI clarity.
    } else if (!arg.startsWith("-") && opts.input === null) {
      opts.input = arg;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  if (!opts.input) {
    throw new Error(
      "Usage: verify-x86_64-loader.mjs <image.cpio|.cpio.gz|rootfs-dir> [--require /path] [--require-libz] [--alpine-release ver] [--manifest path] [--out report.json]",
    );
  }
  return opts;
}

export async function runVerify(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 2;
  }

  const manifest = loadDefaultManifest(opts.manifest);
  const policy = manifest.loaderPolicy ?? {};
  const requiredEntries = [
    ...(manifest.requiredEntries ?? DEFAULT_REQUIRED_ENTRIES),
    ...opts.required,
  ];
  const parsed = await loadStagingInput(opts.input, {
    requiredOs: manifest.distro?.requiredOciOs ?? "linux",
    requiredArch: manifest.distro?.requiredOciArchitecture ?? "amd64",
  });
  const defaultAlpineRel = manifest.distro?.name === "alpine" ? manifest.distro?.version ?? null : null;
  const report = verifyX8664Archive(parsed, {
    allowedInterpreters: policy.allowedInterpreters ?? DEFAULT_ALLOWED_INTERPRETERS,
    defaultLibrarySearchPaths: policy.defaultLibrarySearchPaths ?? DEFAULT_LIB_SEARCH_PATHS,
    requiredEntries: [...new Set(requiredEntries)],
    expectedAlpineRelease: opts.alpineRelease ?? defaultAlpineRel,
    expectedLibzSoname: policy.expectedLibzSoname ?? "libz.so.1",
    expectedLibcSoname: policy.expectedLibcSoname ?? "libc.musl-x86_64.so.1",
    requiredLibzSymbols: policy.requiredLibzSymbols ?? DEFAULT_REQUIRED_LIBZ_SYMBOLS,
    useLdSoConf: policy.useLdSoConf ?? false,
    requireLibz: opts.requireLibz,
    scanAllElfs: opts.scanAllElfs && (policy.scanAllElfs ?? true),
    strictSymlinks: policy.strictSymlinks ?? true,
    forbidArm64Substitution: policy.forbidArm64Substitution ?? true,
    forbidWafexOrFex: policy.forbidWafexOrFex ?? true,
  });

  const payload = {
    input: opts.input,
    inputSha256: parsed.sha256 ?? null,
    ociProvenance: parsed.ociProvenance ?? null,
    targetKernel: manifest.targetKernel ?? null,
    ...report,
  };
  const json = `${JSON.stringify(payload, null, 2)}\n`;
  if (opts.out) {
    await fsp.mkdir(path.dirname(opts.out), { recursive: true });
    await fsp.writeFile(opts.out, json, "utf8");
  }
  process.stdout.write(json);
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runVerify(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => {
      process.stderr.write(`${err.stack ?? err.message}\n`);
      process.exitCode = 1;
    },
  );
}
