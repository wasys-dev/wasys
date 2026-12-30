// SPDX-License-Identifier: MIT
// Strict non-screenshot / non-timeout browser oracle for vk_wayland_probe on
// pinned pithings/unkernel @ 3aa13b15 test/vk/x86-game-check.mjs.
//
// Enforces GAME-THUNKS-20261230.md Acceptance Step 1:
//   1. Clean exit (timedOut === false, code === 0, clean === true, VK_PROBE_EXIT).
//   2. Explicit guest Vulkan init, swapchain, indexed/vertex geometry, shaders,
//      click, and before/after phase markers.
//   3. Wayland externalImage integrity (externalCommits > 0, resolves > 0, nulls === 0).
//   4. Contrasting background vs foreground indexed geometry pixels (rejects uniform
//      solid fill) AND deterministic before->after RGB transition after --click.
//   5. Non-empty capture-shaders / translated shader count (>= 2, refusals === 0).
//   6. Optional/required audio sample verification hook (non-zero PCM, underrun check).
//   7. Structured telemetry + explicit rendererClass tagging
//      ("swiftshader_functional_only" with perfClaimAllowed: false vs "hardware_gpu").

export const EXPECTED_BG_RGB = [24, 32, 48];
export const EXPECTED_BEFORE_RGB = [24, 144, 232];
export const EXPECTED_AFTER_RGB = [232, 144, 24];

export function classifyRenderer(rendererInfo = "", deviceName = "") {
  const combined = `${rendererInfo} ${deviceName}`;
  if (/swiftshader|llvmpipe|lavapipe|software/i.test(combined)) {
    return "swiftshader_functional_only";
  }
  return "hardware_gpu";
}

function rgbDistMax(a, b) {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

function isRgb(v) {
  return Array.isArray(v) && v.length === 3 && v.every((c) => Number.isFinite(c) && c >= 0 && c <= 255);
}

function isValidFrame(frame) {
  return (
    frame &&
    Number.isFinite(frame.width) && frame.width > 0 &&
    Number.isFinite(frame.height) && frame.height > 0 &&
    isRgb(frame.fgRgb ?? frame.rgb) &&
    Number.isFinite(frame.black) && frame.black < 0.99 &&
    Number.isFinite(frame.mean) && frame.mean >= 5
  );
}

function checkContrast(label, frame, expectedFg, tolerance, minDelta, failures) {
  const fg = frame.fgRgb ?? frame.rgb;
  const bg = frame.bgRgb;
  if (rgbDistMax(fg, expectedFg) > tolerance) {
    failures.push(`${label}_fg_rgb_mismatch:${fg.join(",")}`);
  }
  if (Number.isFinite(frame.colours) && frame.colours < 2) {
    failures.push(`${label}_uniform_solid_screen`);
  }
  if (!isRgb(bg)) {
    failures.push(`${label}_bg_rgb_missing`);
  } else {
    if (rgbDistMax(bg, EXPECTED_BG_RGB) > tolerance) {
      failures.push(`${label}_bg_rgb_mismatch:${bg.join(",")}`);
    }
    const bgFgBig = [0, 1, 2].filter((c) => Math.abs(fg[c] - bg[c]) >= minDelta);
    if (bgFgBig.length < 1) {
      failures.push(`${label}_no_geometry_contrast`);
    }
  }
}

export function evaluateVkBrowserRun(report, opts = {}) {
  const tolerance = opts.colorTolerance ?? 16;
  const minDelta = opts.minChannelDelta ?? 40;
  const expectedShaders = opts.expectedShaderCount ?? 2;
  const requireAudio = opts.requireAudio === true;
  const maxUnderruns = opts.maxUnderruns ?? 0;
  const failures = [];

  const exit = report?.exit ?? {};
  const guestLog = String(report?.guestLog ?? "");
  const wl = report?.wayland ?? {};
  const cs = report?.captureShaders ?? {};

  // 1. Clean exit, zero timeout passes.
  if (exit.timedOut === true) failures.push("exit_timed_out");
  if (exit.code !== 0) failures.push(`exit_code_nonzero:${exit.code}`);
  if (exit.clean !== true) failures.push("exit_not_clean");
  if (!/^VK_PROBE_EXIT\s+status=0\s+.*clicked=1\s+clean=1$/m.test(guestLog)) {
    failures.push("missing_guest_clean_exit_marker");
  }

  // 2. Guest Vulkan init / swapchain / indexed geometry / shaders / click / frames.
  const initMatch = guestLog.match(/^VK_PROBE_INIT\s+api=(\d+\.\d+\.\d+)\s+device="([^"]+)"/m);
  if (!initMatch) failures.push("missing_vk_probe_init");
  if (!/^VK_PROBE_SWAPCHAIN\s+ok=1\s+width=\d+\s+height=\d+\s+images=\d+/m.test(guestLog)) {
    failures.push("missing_vk_probe_swapchain");
  }
  if (!/^VK_PROBE_GEOMETRY\s+mode=indexed_vertex\s+vertices=4\s+indices=6\b/m.test(guestLog)) {
    failures.push("missing_indexed_vertex_geometry_marker");
  }
  if (!/^VK_PROBE_SHADERS\s+count=(\d+)/m.test(guestLog)) {
    failures.push("missing_vk_probe_shaders");
  }
  if (!/^VK_PROBE_CLICK\s+state=1\b/m.test(guestLog)) {
    failures.push("missing_vk_probe_click");
  }
  if (!/^VK_PROBE_FRAME\s+idx=\d+\s+phase=before\b/m.test(guestLog)) {
    failures.push("missing_vk_probe_frame_before");
  }
  if (!/^VK_PROBE_FRAME\s+idx=\d+\s+phase=after\b/m.test(guestLog)) {
    failures.push("missing_vk_probe_frame_after");
  }

  // Parse frame timing telemetry if emitted.
  const tMatch = guestLog.match(
    /^VK_PROBE_TIMING\s+frames=(\d+)\s+first_frame_ms=([\d.]+)\s+p50_ms=([\d.]+)\s+p95_ms=([\d.]+)/m,
  );
  const firstFrameMs = tMatch ? Number(tMatch[2]) : null;
  const frameP50Ms = tMatch ? Number(tMatch[3]) : null;
  const frameP95Ms = tMatch ? Number(tMatch[4]) : null;

  // 3. Wayland externalImage integrity.
  if (!Number.isFinite(wl.externalCommits) || wl.externalCommits <= 0) {
    failures.push("wayland_no_external_commits");
  }
  if (!Number.isFinite(wl.resolves) || wl.resolves <= 0) {
    failures.push("wayland_no_external_resolves");
  }
  if (wl.nulls !== 0) {
    failures.push(`wayland_null_resolves:${wl.nulls}`);
  }
  if (!Array.isArray(wl.errors) || wl.errors.length !== 0) {
    failures.push("wayland_errors_present");
  }

  // 4. Contrasting indexed geometry + deterministic post-click pixel transition.
  const before = report?.beforeFrame;
  const after = report?.afterFrame;
  if (!isValidFrame(before)) failures.push("before_frame_missing_or_blank");
  if (!isValidFrame(after)) failures.push("after_frame_missing_or_blank");
  if (isValidFrame(before) && isValidFrame(after)) {
    checkContrast("before", before, EXPECTED_BEFORE_RGB, tolerance, minDelta, failures);
    checkContrast("after", after, EXPECTED_AFTER_RGB, tolerance, minDelta, failures);
    const bfg = before.fgRgb ?? before.rgb;
    const afg = after.fgRgb ?? after.rgb;
    const bigChannels = [0, 1, 2].filter((c) => Math.abs(afg[c] - bfg[c]) >= minDelta);
    if (bigChannels.length < 2) {
      failures.push("click_color_delta_too_small");
    }
  }

  // 5. Non-empty capture-shaders / translated shader count with zero refusals.
  const shaders = Array.isArray(cs.shaders) ? cs.shaders : [];
  if (shaders.length < expectedShaders) {
    failures.push(`insufficient_captured_shaders:${shaders.length}<${expectedShaders}`);
  }
  for (const s of shaders) {
    if (!s || typeof s.stage !== "string" || typeof s.wgsl !== "string" || s.wgsl.trim().length === 0) {
      failures.push("empty_or_invalid_captured_shader");
      break;
    }
  }
  if (cs.refusals !== 0) {
    failures.push(`shader_refusals:${cs.refusals}`);
  }

  // 6. Optional/required audio sample verification hook (coordinates with C1 libasound).
  let audioStatus = "not_requested";
  const audio = report?.audio;
  if (requireAudio || audio !== undefined) {
    if (!audio || !Number.isFinite(audio.capturedSamples) || audio.capturedSamples <= 0) {
      audioStatus = "missing";
      if (requireAudio) failures.push("audio_samples_missing");
    } else if (!Number.isFinite(audio.nonZeroSamples) || audio.nonZeroSamples <= 0) {
      audioStatus = "silent";
      if (requireAudio) failures.push("audio_samples_silent");
    } else if (!Number.isFinite(audio.underruns) || audio.underruns > maxUnderruns) {
      audioStatus = "underrun";
      if (requireAudio) failures.push(`audio_underruns:${audio.underruns}>${maxUnderruns}`);
    } else {
      audioStatus = "pass";
    }
  }

  const deviceName = initMatch ? initMatch[2] : "";
  const rendererClass = classifyRenderer(report?.rendererInfo ?? "", deviceName);

  return {
    ok: failures.length === 0,
    failures,
    apiVersion: initMatch ? initMatch[1] : null,
    deviceName: deviceName || null,
    rendererClass,
    perfClaimAllowed: false,
    shaderCount: shaders.length,
    firstFrameMs,
    frameP50Ms,
    frameP95Ms,
    audioStatus,
  };
}
