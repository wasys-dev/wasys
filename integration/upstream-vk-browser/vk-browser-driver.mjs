// SPDX-License-Identifier: MIT
// Reusable dual-shutdown browser test driver wrapping pinned pithings/unkernel @ 3aa13b15
// test/vk/x86-game-check.mjs (ZERO duplicate display/wland/audio stack).
// Enforces GAME-THUNKS-20261230.md Acceptance Step 1:
//   - Two back-to-back clean runs (both must pass oracle + zero leaked processes/pages).
//   - Structured telemetry JSON (rendererClass, perfClaimAllowed, frame p50/p95, audioStatus).
import { evaluateVkBrowserRun } from "./vk-browser-oracle.mjs";

export function buildGameCheckArgs(cfg) {
  if (!cfg?.kernel || !cfg?.disk) {
    throw new Error("kernel and disk paths are required");
  }
  const every = cfg.everySecs ?? 2;
  const click = cfg.clickSpec ?? "4:128,128";
  const program = cfg.program ?? "/game/vk_wayland_probe";
  const vert = cfg.vert ?? "/game/probe.vert.spv";
  const frag = cfg.frag ?? "/game/probe.frag.spv";
  const args = [
    cfg.gameCheckScript ?? "test/vk/x86-game-check.mjs",
    "--kernel", cfg.kernel,
    "--disk", cfg.disk,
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
