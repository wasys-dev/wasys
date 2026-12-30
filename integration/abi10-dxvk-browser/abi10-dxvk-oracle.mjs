// SPDX-License-Identifier: MIT
// ABI 10 live Chromium D3D9 -> D3D11 (DXVK 1.10.3) pixel oracle & dual clean-close driver
// matching pithings/unkernel @ 242405bba3ba617b63044c03e6d7d8ce53bf82f1
// (test/wine/browser-check.mjs, browser-page.js, page-check.mjs:328-344).
//
// Enforces:
//   1. Strict ABI 10 + unkernel@242405bb + DXVK 1.10.3 + explicit guestArch split.
//   2. D3D9-first, then D3D11 via DXVK 1.10.3 (exact order & both stages required!).
//   3. Real pixel checks: corner RGB ~ [32,48,80], colours >= 16, non-bg pixels > 5%,
//      animation/input changedPixels > 1000.
//   4. Refusal-only --capture-shaders (shader-fail-N.{spv,json,wgsl}; empty dir = PASS).
//   5. No silent renderer errors / device lost / spoofed DXVK version.
//   6. Clean browser + guest close TWICE with zero leaked processes/pages.
//   7. Explicit rendererClass ("swiftshader_functional_only" => perfClaimAllowed: false).
import { existsSync, readdirSync } from "node:fs";
import {
  CPU_PATH_MAP,
  PINNED_DXVK_VERSION,
  PINNED_UNKERNEL_ABI,
  PINNED_UNKERNEL_SHA,
  validateAbi10ManifestObject,
} from "./abi10-dxvk-manifest.mjs";

export const EXPECTED_CLEAR_RGB = [32, 48, 80];
export const REQUIRED_STAGES_ORDER = ["d3d9dxvk", "d3d11dxvk"];
const SHADER_FAIL_RE = /^(shader-fail-\d+)\.(spv|json|wgsl)$/;
const UNSUPPORTED_PIPELINE_RE =
  /refused pipeline|unsupported.*shader|geometry shaders are unsupported|tessellation shaders are unsupported|missing draw|pipeline.*skipped/i;

/**
 * Extracts unsupported-pipeline / refused-pipeline / missing-draw lines from
 * guest stderr + host page log so FL11_0 or exit=0 alone can NEVER pass (#7018).
 */
export function findUnsupportedPipelineLines(logText = "") {
  return String(logText ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && UNSUPPORTED_PIPELINE_RE.test(l));
}

export function classifyRenderer(rendererInfo = "") {
  if (/swiftshader|llvmpipe|lavapipe|software/i.test(String(rendererInfo))) {
    return "swiftshader_functional_only";
  }
  return "hardware_gpu";
}

export function countCaptureShaderRefusals(outDir) {
  if (!outDir || !existsSync(outDir)) {
    return { refusals: 0, refusalFiles: [] };
  }
  const refusalFiles = readdirSync(outDir)
    .filter((name) => SHADER_FAIL_RE.test(name))
    .sort();
  const stems = new Set(refusalFiles.map((n) => n.match(SHADER_FAIL_RE)[1]));
  return { refusals: stems.size, refusalFiles };
}

function nearRgb(a, b, tol) {
  return (
    Array.isArray(a) &&
    a.length === 3 &&
    a.every((v, i) => Number.isFinite(v) && Math.abs(v - b[i]) <= tol)
  );
}

/**
 * Evaluates a single D3D9-then-D3D11 DXVK 1.10.3 browser run against ABI 10 rules.
 */
export function evaluateAbi10DxvkRun(report, manifest, opts = {}) {
  const failures = [];
  const cornerTol = opts.cornerTolerance ?? 6;
  const minColours = opts.minColours ?? 16;
  const minOffRatio = opts.minOffRatio ?? 0.05;
  const minAnimDelta = opts.minAnimationDelta ?? 1000;

  // 1. Validate manifest ABI 10 + arch + DXVK 1.10.3 identity.
  const mv = validateAbi10ManifestObject(manifest);
  if (!mv.ok) {
    for (const e of mv.errors) failures.push(`manifest:${e}`);
  }
  if (report?.abi !== PINNED_UNKERNEL_ABI) {
    failures.push(`run_abi_mismatch:got=${report?.abi}:want=${PINNED_UNKERNEL_ABI}`);
  }
  if (String(report?.unkernelPin ?? "").toLowerCase() !== PINNED_UNKERNEL_SHA) {
    failures.push(`run_unkernel_pin_mismatch:got=${report?.unkernelPin}`);
  }
  if (report?.guestArch !== manifest?.guestArch) {
    failures.push(`run_guest_arch_mismatch:got=${report?.guestArch}:manifest=${manifest?.guestArch}`);
  }
  if (report?.dxvkVersion !== PINNED_DXVK_VERSION) {
    failures.push(`run_dxvk_version_mismatch:got=${report?.dxvkVersion}:want=${PINNED_DXVK_VERSION}`);
  }

  // 2. Clean exit check.
  const exit = report?.exit ?? {};
  if (exit.timedOut === true) failures.push("exit_timed_out");
  if (exit.code !== 0) failures.push(`exit_code_nonzero:${exit.code}`);
  if (exit.clean !== true) failures.push("exit_not_clean");

  // 3. Renderer error / device lost / missing-draw / unsupported-pipeline checks (#7018).
  // FL11_0 reporting or process exit 0 alone NEVER certifies the renderer!
  const vkLost = report?.vk?.stats?.renderer?.lost ?? 0;
  const vkErrors = report?.vk?.stats?.renderer?.errors ?? 0;
  const vkDraws = report?.vk?.stats?.renderer?.draws;
  if (vkLost > 0) failures.push(`vk_device_lost:${vkLost}`);
  if (vkErrors > 0) failures.push(`vk_renderer_errors:${vkErrors}`);
  if (Number.isFinite(vkDraws) && vkDraws <= 0) failures.push(`missing_draws:${vkDraws}`);
  const unsupportedPipelineLogs = findUnsupportedPipelineLines(
    `${report?.pageLog ?? ""}\n${report?.guestLog ?? ""}`,
  );
  if (unsupportedPipelineLogs.length > 0) {
    failures.push(`unsupported_pipeline_detected:${unsupportedPipelineLogs.length}`);
  }

  // 4. Refusal-only --capture-shaders (browser-page.js:17-27).
  const cs = report?.captureShaders ?? {};
  const refusalFiles = Array.isArray(cs.refusalFiles) ? cs.refusalFiles : [];
  const stems = new Set(
    refusalFiles.map((n) => {
      const m = String(n).match(SHADER_FAIL_RE);
      return m ? m[1] : String(n);
    }),
  );
  const shaderRefusals = Math.max(Number.isFinite(cs.refusals) ? cs.refusals : 0, stems.size);
  if (shaderRefusals !== 0) failures.push(`shader_refusals:${shaderRefusals}`);

  // 5. D3D9-first, then D3D11 via DXVK 1.10.3 pixel oracle (page-check.mjs:328-344).
  const stages = Array.isArray(report?.stages) ? report.stages : [];
  const stageNames = stages.map((s) => s?.name);
  const idx9 = stageNames.indexOf("d3d9dxvk");
  const idx11 = stageNames.indexOf("d3d11dxvk");
  if (idx9 === -1) failures.push("missing_stage:d3d9dxvk");
  if (idx11 === -1) failures.push("missing_stage:d3d11dxvk");
  if (idx9 !== -1 && idx11 !== -1 && idx9 > idx11) {
    failures.push("wrong_stage_order:d3d11dxvk_before_d3d9dxvk");
  }

  const stageSummaries = [];
  for (const name of REQUIRED_STAGES_ORDER) {
    const s = stages.find((x) => x?.name === name);
    if (!s) continue;
    const sf = [];
    if (s.exitCode !== 0) sf.push(`${name}:exit_nonzero:${s.exitCode}`);
    if (s.dxvkVersion !== undefined && s.dxvkVersion !== PINNED_DXVK_VERSION) {
      sf.push(`${name}:dxvk_version_mismatch:${s.dxvkVersion}`);
    }
    const px = s.pixels;
    if (!px || !Number.isFinite(px.width) || !Number.isFinite(px.height) || px.width <= 0 || px.height <= 0) {
      sf.push(`${name}:pixels_missing`);
    } else {
      if (!nearRgb(px.cornerRgb, EXPECTED_CLEAR_RGB, cornerTol)) {
        sf.push(`${name}:corner_rgb_mismatch:${Array.isArray(px.cornerRgb) ? px.cornerRgb.join(",") : px.cornerRgb}`);
      }
      if (!Number.isFinite(px.colours) || px.colours < minColours) {
        sf.push(`${name}:insufficient_colours:${px.colours}<${minColours}`);
      }
      const total = px.width * px.height;
      if (!Number.isFinite(px.offBgPixels) || px.offBgPixels <= total * minOffRatio) {
        sf.push(`${name}:blank_or_flat_frame:${px.offBgPixels}/${total}`);
      }
      if (!Number.isFinite(px.changedPixels) || px.changedPixels <= minAnimDelta) {
        sf.push(`${name}:animation_delta_too_small:${px.changedPixels}`);
      }
    }
    if (opts.requireFrames60 && s.frames60Pass !== true) {
      sf.push(`${name}:frames60_not_pass`);
    }
    if (s.closeOnEscape === false) {
      sf.push(`${name}:escape_close_failed`);
    }
    for (const f of sf) failures.push(f);
    stageSummaries.push({
      name,
      ok: sf.length === 0,
      colours: px?.colours ?? null,
      offBgPixels: px?.offBgPixels ?? null,
      changedPixels: px?.changedPixels ?? null,
      fps: s.fps ?? null,
    });
  }

  const rendererClass = classifyRenderer(report?.rendererInfo ?? "");
  return {
    ok: failures.length === 0,
    failures,
    abi: report?.abi ?? null,
    guestArch: report?.guestArch ?? null,
    cpuPath: CPU_PATH_MAP[report?.guestArch] ?? "unknown",
    dxvkVersion: report?.dxvkVersion ?? null,
    rendererClass,
    // SwiftShader is functional-only; never allow performance claims.
    perfClaimAllowed: false,
    shaderRefusals,
    unsupportedPipelineLogs,
    stages: stageSummaries,
    firstFrameMs: report?.firstFrameMs ?? null,
    frameP50Ms: report?.frameP50Ms ?? null,
    frameP95Ms: report?.frameP95Ms ?? null,
  };
}

/**
 * Builds the exact browser-check.mjs CLI args for pithings/unkernel @ 242405bb.
 */
export function buildBrowserCheckArgs(manifest, opts = {}) {
  const mv = validateAbi10ManifestObject(manifest);
  if (!mv.ok) {
    throw new Error(`cannot build browser-check args: ${mv.errors.join(", ")}`);
  }
  const args = [
    opts.browserCheckScript ?? "test/wine/browser-check.mjs",
    "--flavour", manifest.flavour,
    "--probes", "vk,gl,d3d9@dxvk-1,d3d11@dxvk-1",
    "--capture-shaders",
  ];
  if (opts.gpu === true) args.push("--gpu");
  if (opts.sound === true) args.push("--sound");
  if (opts.outDir) args.push("--out", opts.outDir);
  if (opts.memMiB) args.push("--mem", String(opts.memMiB));
  if (opts.cpus) args.push("--cpus", String(opts.cpus));
  if (opts.timeoutSecs) args.push("--timeout", String(opts.timeoutSecs));
  if (manifest.assets?.kernel?.path) args.push("--kernel", manifest.assets.kernel.path);
  if (manifest.assets?.wineData?.path) args.push("--disk", manifest.assets.wineData.path);
  return args;
}

/**
 * Enforces two back-to-back clean runs (both passing D3D9->D3D11 DXVK 1.10.3
 * oracle AND zero leaked browser/guest processes or pages).
 */
export async function runDualAbi10DxvkCheck(manifest, runAttempt, oracleOpts = {}) {
  if (typeof runAttempt !== "function") {
    throw new Error("runAttempt callback is required");
  }
  const runs = [];
  const failures = [];

  for (let idx = 1; idx <= 2; ++idx) {
    const attempt = await runAttempt(idx);
    const leakedProcesses = attempt?.leakedProcesses ?? 0;
    const leakedPages = attempt?.leakedPages ?? 0;
    const evalRes = evaluateAbi10DxvkRun(attempt?.report, manifest, oracleOpts);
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
      ...evalRes,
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
    abi: manifest?.abi ?? null,
    guestArch: manifest?.guestArch ?? null,
    rendererClass,
    perfClaimAllowed: false,
    failures,
    runs,
  };
}
