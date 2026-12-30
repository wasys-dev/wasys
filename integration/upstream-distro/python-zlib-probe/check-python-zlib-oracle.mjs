#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import fsp from "node:fs/promises";
import { pathToFileURL } from "node:url";

const REQUIRED_LEGS = [
  "stock-disabled",
  "stock-enabled",
  "thunk-disabled",
  "thunk-enabled",
];

function extractMarker(text, key) {
  const re = new RegExp(`^${key}=(.*)$`, "m");
  const match = re.exec(text);
  return match ? match[1].trim() : null;
}

function parseStats(text) {
  // Accept structured JSON marker (Z3_THUNK_STATS={...}) or key=value lines emitted by probe SO.
  const jsonLine = extractMarker(text, "Z3_THUNK_STATS");
  if (jsonLine) {
    const parsed = JSON.parse(jsonLine);
    return {
      thunk_ok: Number(parsed.thunk_ok ?? 0),
      bytes_thunked: Number(parsed.bytes_thunked ?? 0),
    };
  }
  const okMatch = /\bthunk_ok=(\d+)\b/.exec(text);
  const bytesMatch = /\bbytes_thunked=(\d+)\b/.exec(text);
  if (okMatch || bytesMatch) {
    return {
      thunk_ok: okMatch ? Number(okMatch[1]) : 0,
      bytes_thunked: bytesMatch ? Number(bytesMatch[1]) : 0,
    };
  }
  return null;
}

export function evaluatePythonZlibRuns(runs) {
  const errors = [];
  const byLabel = new Map();

  for (const run of runs) {
    byLabel.set(run.label, run);
  }

  for (const req of REQUIRED_LEGS) {
    if (!byLabel.has(req)) {
      errors.push(`Missing required leg: ${req}`);
    }
  }

  let refDigest = null;
  let refSizesJson = null;
  const summaries = {};

  for (const label of REQUIRED_LEGS) {
    const run = byLabel.get(label);
    if (!run) continue;

    const stdout = (run.stdout ?? "").replaceAll("\r", "");
    const stderr = (run.stderr ?? "").replaceAll("\r", "");
    const combined = `${stdout}\n${stderr}`;
    const exit = run.exit ?? {};

    if (exit.code !== 0 || exit.kind !== "halt" || exit.reason !== "halt") {
      errors.push(
        `${label}: unclean exit ${JSON.stringify(exit)} (expected {code:0, kind:"halt", reason:"halt"})`,
      );
    }

    const powerdownGuest = extractMarker(stdout, "Z3_POWERDOWN") === "1";
    const powerdownKernel = /reboot: Power down|kernel exited: (power off|halt) \(code 0\)/.test(combined);
    if (!powerdownGuest || !powerdownKernel) {
      errors.push(`${label}: missing powerdown markers (guest=${powerdownGuest}, kernel=${powerdownKernel})`);
    }

    const osVer = extractMarker(stdout, "Z3_BOOT_OS");
    const archName = extractMarker(stdout, "Z3_BOOT_ARCH");
    if (osVer !== "3.21.3") errors.push(`${label}: Z3_BOOT_OS='${osVer}' (expected '3.21.3')`);
    if (archName !== "x86_64") errors.push(`${label}: Z3_BOOT_ARCH='${archName}' (expected 'x86_64')`);

    const pyExit = extractMarker(stdout, "PY_ZLIB_EXIT");
    if (pyExit !== "0") errors.push(`${label}: PY_ZLIB_EXIT='${pyExit}' (expected '0')`);

    const resultRaw = extractMarker(stdout, "PY_ZLIB_RESULT");
    let result = null;
    if (!resultRaw) {
      errors.push(`${label}: missing PY_ZLIB_RESULT`);
    } else {
      try {
        result = JSON.parse(resultRaw);
      } catch (err) {
        errors.push(`${label}: invalid PY_ZLIB_RESULT JSON (${err.message})`);
      }
    }

    if (result) {
      if (result.split_mismatch !== 0) {
        errors.push(`${label}: split_mismatch=${result.split_mismatch}`);
      }
      const sizesJson = JSON.stringify(result.sizes ?? {});
      if (refDigest === null) {
        refDigest = result.digest;
        refSizesJson = sizesJson;
      } else if (result.digest !== refDigest || sizesJson !== refSizesJson) {
        errors.push(`${label}: checksum digest mismatch (${result.digest} != ${refDigest})`);
      }
    }

    const stats = parseStats(combined);
    if (!stats) {
      errors.push(`${label}: missing thunk counter stats (Z3_THUNK_STATS / thunk_ok / bytes_thunked)`);
    } else if (label === "thunk-enabled") {
      if (!(stats.thunk_ok > 0) || !(stats.bytes_thunked > 0)) {
        errors.push(
          `${label}: expected thunk_ok > 0 && bytes_thunked > 0 (got ${JSON.stringify(stats)}; never claim Thunk via fallback)`,
        );
      }
    } else if (stats.thunk_ok !== 0 || stats.bytes_thunked !== 0) {
      errors.push(`${label}: expected thunk_ok == 0 && bytes_thunked == 0 (got ${JSON.stringify(stats)})`);
    }

    summaries[label] = {
      exit,
      os: osVer,
      arch: archName,
      pyExit,
      digest: result?.digest ?? null,
      stats,
    };
  }

  return {
    ok: errors.length === 0,
    referenceDigest: refDigest,
    legs: summaries,
    errors,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const inputPath = process.argv[2];
  if (!inputPath) {
    process.stderr.write("Usage: check-python-zlib-oracle.mjs <runs.json>\n");
    process.exitCode = 2;
  } else {
    fsp.readFile(inputPath, "utf8").then(
      (raw) => {
        const report = evaluatePythonZlibRuns(JSON.parse(raw));
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        process.exitCode = report.ok ? 0 : 1;
      },
      (err) => {
        process.stderr.write(`${err.stack ?? err.message}\n`);
        process.exitCode = 1;
      },
    );
  }
}
