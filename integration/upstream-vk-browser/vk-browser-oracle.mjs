// SPDX-License-Identifier: MIT
// Strict non-screenshot / non-timeout browser oracle for vk_wayland_probe on
// pinned pithings/unkernel @ 3aa13b15 test/vk/x86-game-check.mjs.
//
// NEVER passes on a screenshot or timeout alone. Enforces:
//   1. Clean exit (timedOut === false, code === 0, clean === true, VK_PROBE_EXIT).
//   2. Explicit guest Vulkan init markers (api, device, swapchain, shaders, click, before/after).
//   3. Wayland externalImage integrity (externalCommits > 0, resolves > 0, nulls === 0, errors === 0).
//   4. Deterministic before-click vs after-click RGB transition matching shader constants.
//   5. Non-empty capture-shaders / translated shader count (>= 2, refusals === 0).
//   6. Explicit rendererClass tagging ("swiftshader_functional_only" vs "hardware_gpu"),
//      never claiming hardware performance from SwiftShader.

export const EXPECTED_BEFORE_RGB = [24, 96, 224];
export const EXPECTED_AFTER_RGB = [224, 140, 24];

export function classifyRenderer(rendererInfo = "", deviceName = "") {
  const combined = `${rendererInfo} ${deviceName}`;
  if (/swiftshader|llvmpipe|lavapipe|software/i.test(combined)) {
    return "swiftshader_functional_only";
  }
  return "hardware_gpu";
}

function rgbDistMax(a, b) {
  return Math.max(
    Math.abs(a[0] - b[0]),
    Math.abs(a[1] - b[1]),
    Math.abs(a[2] - b[2]),
  );
}

function isValidFrame(frame) {
  return (
    frame &&
    Number.isFinite(frame.width) && frame.width > 0 &&
    Number.isFinite(frame.height) && frame.height > 0 &&
    Array.isArray(frame.rgb) && frame.rgb.length === 3 &&
    frame.rgb.every((c) => Number.isFinite(c) && c >= 0 && c <= 255) &&
    Number.isFinite(frame.black) && frame.black < 0.99 &&
    Number.isFinite(frame.mean) && frame.mean >= 5
  );
}

export function evaluateVkBrowserRun(report, opts = {}) {
  const tolerance = opts.colorTolerance ?? 16;
  const minDelta = opts.minChannelDelta ?? 40;
  const expectedShaders = opts.expectedShaderCount ?? 2;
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

  // 2. Guest Vulkan init / swapchain / click / phase markers.
  const initMatch = guestLog.match(/^VK_PROBE_INIT\s+api=(\d+\.\d+\.\d+)\s+device="([^"]+)"/m);
  if (!initMatch) failures.push("missing_vk_probe_init");
  if (!/^VK_PROBE_SWAPCHAIN\s+ok=1\s+width=\d+\s+height=\d+\s+images=\d+/m.test(guestLog)) {
    failures.push("missing_vk_probe_swapchain");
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

  // 4. Deterministic non-blank before/after pixel transition matching shader output.
  const before = report?.beforeFrame;
  const after = report?.afterFrame;
  if (!isValidFrame(before)) failures.push("before_frame_missing_or_blank");
  if (!isValidFrame(after)) failures.push("after_frame_missing_or_blank");
  if (isValidFrame(before) && isValidFrame(after)) {
    if (rgbDistMax(before.rgb, EXPECTED_BEFORE_RGB) > tolerance) {
      failures.push(`before_rgb_mismatch:${before.rgb.join(",")}`);
    }
    if (rgbDistMax(after.rgb, EXPECTED_AFTER_RGB) > tolerance) {
      failures.push(`after_rgb_mismatch:${after.rgb.join(",")}`);
    }
    const bigChannels = [0, 1, 2].filter((c) => Math.abs(after.rgb[c] - before.rgb[c]) >= minDelta);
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
  };
}
