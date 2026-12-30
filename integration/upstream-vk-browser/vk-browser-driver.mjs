// SPDX-License-Identifier: MIT
// Reusable dual-shutdown browser test driver wrapping pinned pithings/unkernel @ 3aa13b15
// test/vk/x86-game-check.mjs (ZERO duplicate display/wland/audio stack).
// Enforces GAME-THUNKS-20261230.md Acceptance Step 1:
//   - Two back-to-back clean runs (both must pass oracle + zero leaked processes/pages).
//   - Structured telemetry JSON (rendererClass, perfClaimAllowed, frame p50/p95, audioStatus).
//   - SoundSink tap aligned with unkernel@3aa13b15 js/core/sound.ts (U8=1, S16_LE=2).
//   - --bundle-manifest SHA-256 verifier for C3's codex/c3-vk-bundle artifact.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { evaluateVkBrowserRun } from "./vk-browser-oracle.mjs";

export const SOUND_FORMAT_U8 = 1;
export const SOUND_FORMAT_S16_LE = 2;

/**
 * Non-invasive SoundSink tap matching unkernel@3aa13b15 js/core/sound.ts.
 * Does NOT duplicate any audio device or mixer; simply records PCM stats
 * while forwarding chunks if an optional downstream sink is supplied.
 */
export function createSoundTapSink(downstream = null) {
  let capturedSamples = 0;
  let nonZeroSamples = 0;
  let chunks = 0;
  let underruns = 0;
  let dropped = 0;
  let lastFormat = null;
  const events = [];

  return {
    rate: downstream?.rate,
    onChunk(chunk) {
      chunks++;
      const fmt = chunk?.format;
      const data = chunk?.data;
      if (fmt) lastFormat = { rate: fmt.rate, channels: fmt.channels, format: fmt.format, frameBytes: fmt.frameBytes };
      if (data && data.length > 0 && fmt) {
        if (fmt.format === SOUND_FORMAT_S16_LE) {
          const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
          for (let i = 0; i + 1 < data.byteLength; i += 2) {
            capturedSamples++;
            if (dv.getInt16(i, true) !== 0) nonZeroSamples++;
          }
        } else if (fmt.format === SOUND_FORMAT_U8) {
          for (let i = 0; i < data.length; i++) {
            capturedSamples++;
            if (data[i] !== 128) nonZeroSamples++;
          }
        }
      }
      if (downstream?.onChunk) return downstream.onChunk(chunk);
    },
    onState(state, event) {
      events.push(event);
      if (downstream?.onState) downstream.onState(state, event);
    },
    reportWorkletStats(msg) {
      if (Number.isFinite(msg?.underruns)) underruns = msg.underruns;
      if (Number.isFinite(msg?.dropped)) dropped = msg.dropped;
    },
    getTelemetry() {
      return { capturedSamples, nonZeroSamples, chunks, underruns, dropped, format: lastFormat, events: [...events] };
    },
  };
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const REQUIRED_MANIFEST_KEYS = ["kernel", "naga", "disk", "probe", "vert", "frag"];

/**
 * Loads and SHA-256 verifies a C3 vk-bundle-manifest.json before launch.
 * Each required key maps to { path, sha256 } (relative paths resolve against
 * the manifest directory). Fails loudly on any missing file or hash mismatch.
 */
export function loadAndVerifyBundleManifest(manifestPath, baseDir = null) {
  const absManifest = resolve(manifestPath);
  if (!existsSync(absManifest)) {
    throw new Error(`bundle manifest not found: ${absManifest}`);
  }
  const raw = JSON.parse(readFileSync(absManifest, "utf8"));
  const root = baseDir ? resolve(baseDir) : resolve(absManifest, "..");
  const resolved = {};
  const verifiedHashes = {};

  for (const key of REQUIRED_MANIFEST_KEYS) {
    const entry = raw?.[key];
    if (!entry || typeof entry.path !== "string" || typeof entry.sha256 !== "string") {
      throw new Error(`manifest missing required {path, sha256} entry for "${key}"`);
    }
    const filePath = resolve(root, entry.path);
    if (!existsSync(filePath)) {
      throw new Error(`manifest asset "${key}" missing on disk: ${filePath}`);
    }
    const actual = sha256File(filePath);
    const expected = entry.sha256.toLowerCase();
    if (actual !== expected) {
      throw new Error(`manifest sha256 mismatch for "${key}": got=${actual} want=${expected}`);
    }
    resolved[key] = filePath;
    verifiedHashes[key] = actual;
  }

  return {
    manifestPath: absManifest,
    kernel: resolved.kernel,
    naga: resolved.naga,
    disk: resolved.disk,
    probe: resolved.probe,
    vert: resolved.vert,
    frag: resolved.frag,
    verifiedHashes,
    program: raw.program ?? "/game/vk_wayland_probe",
    clickSpec: raw.clickSpec ?? "4:128,128",
    everySecs: raw.everySecs ?? 2,
  };
}

export function buildGameCheckArgs(cfg) {
  const loaded = cfg?.bundleManifest ? loadAndVerifyBundleManifest(cfg.bundleManifest, cfg.bundleBaseDir ?? null) : null;
  const kernel = loaded?.kernel ?? cfg?.kernel;
  const disk = loaded?.disk ?? cfg?.disk;
  if (!kernel || !disk) {
    throw new Error("kernel and disk paths (or --bundle-manifest) are required");
  }
  const every = cfg.everySecs ?? loaded?.everySecs ?? 2;
  const click = cfg.clickSpec ?? loaded?.clickSpec ?? "4:128,128";
  const program = cfg.program ?? loaded?.program ?? "/game/vk_wayland_probe";
  const vert = cfg.vert ?? "/game/probe.vert.spv";
  const frag = cfg.frag ?? "/game/probe.frag.spv";
  const args = [
    cfg.gameCheckScript ?? "test/vk/x86-game-check.mjs",
    "--kernel", kernel,
    "--disk", disk,
    "--wayland",
    "--every", String(every),
    "--click", click,
    "--capture-shaders",
  ];
  if (cfg.outDir) args.push("--out", cfg.outDir);
  if (cfg.secs) args.push("--secs", String(cfg.secs));
  if (cfg.memMiB) args.push("--mem", String(cfg.memMiB));
  args.push("--", program, "--vert", vert, "--frag", frag);
  return args;
}

export async function runDualBrowserCheck(cfg, runAttempt, oracleOpts = {}) {
  if (typeof runAttempt !== "function") {
    throw new Error("runAttempt callback is required");
  }
  const runs = [];
  const failures = [];

  for (let idx = 1; idx <= 2; ++idx) {
    const attempt = await runAttempt(idx, buildGameCheckArgs({
      ...cfg,
      outDir: cfg?.outDir ? `${cfg.outDir}/run-${idx}` : undefined,
    }));
    const leakedProcesses = attempt?.leakedProcesses ?? 0;
    const leakedPages = attempt?.leakedPages ?? 0;
    const evalRes = evaluateVkBrowserRun(attempt?.report, oracleOpts);
    const runFailures = [...evalRes.failures];
    if (leakedProcesses !== 0) runFailures.push(`leaked_processes:${leakedProcesses}`);
    if (leakedPages !== 0) runFailures.push(`leaked_pages:${leakedPages}`);

    const ok = runFailures.length === 0;
    if (!ok) {
      failures.push(`dual_shutdown_failed:run${idx}`);
      for (const f of runFailures) failures.push(`run${idx}:${f}`);
    }
    runs.push({
      run: idx,
      ok,
      failures: runFailures,
      apiVersion: evalRes.apiVersion,
      deviceName: evalRes.deviceName,
      rendererClass: evalRes.rendererClass,
      perfClaimAllowed: false,
      shaderCount: evalRes.shaderCount,
      firstFrameMs: evalRes.firstFrameMs,
      frameP50Ms: evalRes.frameP50Ms,
      frameP95Ms: evalRes.frameP95Ms,
      audioStatus: evalRes.audioStatus,
      leakedProcesses,
      leakedPages,
    });
  }

  const rendererClass = runs.some((r) => r.rendererClass === "swiftshader_functional_only")
    ? "swiftshader_functional_only"
    : (runs[0]?.rendererClass ?? "unknown");

  return {
    ok: failures.length === 0 && runs.length === 2 && runs.every((r) => r.ok),
    dualShutdownOk: runs.length === 2 && runs.every((r) => r.ok),
    rendererClass,
    perfClaimAllowed: false,
    failures,
    runs,
  };
}
