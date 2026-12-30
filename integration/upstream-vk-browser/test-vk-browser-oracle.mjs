// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { evaluateVkBrowserRun } from "./vk-browser-oracle.mjs";

function makePassingReport(overrides = {}) {
  const base = {
    exit: { timedOut: false, code: 0, clean: true },
    rendererInfo: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))",
    guestLog: [
      'VK_PROBE_INIT api=1.2.314 device="kwvk WebGPU" vendor=0x0000 device_id=0x0000 type=4',
      "VK_PROBE_SWAPCHAIN ok=1 width=256 height=256 images=2 format=44",
      "VK_PROBE_SHADERS count=2 vert=probe.vert.spv frag=probe.frag.spv",
      "VK_PROBE_FRAME idx=0 phase=before rgb=24,96,224",
      "VK_PROBE_CLICK state=1 x=128.0 y=128.0",
      "VK_PROBE_FRAME idx=4 phase=after rgb=224,140,24",
      "VK_PROBE_EXIT status=0 frames=9 clicked=1 clean=1",
    ].join("\n"),
    wayland: { externalCommits: 9, resolves: 9, nulls: 0, errors: [] },
    beforeFrame: { width: 256, height: 256, rgb: [24, 96, 224], black: 0.0, mean: 114.7 },
    afterFrame: { width: 256, height: 256, rgb: [224, 140, 24], black: 0.0, mean: 129.3 },
    captureShaders: {
      refusals: 0,
      shaders: [
        { stage: "vertex", wgsl: "@vertex fn main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }" },
        { stage: "fragment", wgsl: "@fragment fn main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }" },
      ],
    },
  };
  return { ...base, ...overrides };
}

test("passes valid SwiftShader run and tags swiftshader_functional_only", () => {
  const res = evaluateVkBrowserRun(makePassingReport());
  assert.equal(res.ok, true);
  assert.deepEqual(res.failures, []);
  assert.equal(res.apiVersion, "1.2.314");
  assert.equal(res.rendererClass, "swiftshader_functional_only");
  assert.equal(res.perfClaimAllowed, false);
  assert.equal(res.shaderCount, 2);
});

test("passes valid hardware GPU run and tags hardware_gpu", () => {
  const res = evaluateVkBrowserRun(makePassingReport({ rendererInfo: "NVIDIA GeForce RTX 4090" }));
  assert.equal(res.ok, true);
  assert.equal(res.rendererClass, "hardware_gpu");
  assert.equal(res.perfClaimAllowed, false);
});

test("rejects timeout exit even with valid frames", () => {
  const res = evaluateVkBrowserRun(makePassingReport({ exit: { timedOut: true, code: 0, clean: true } }));
  assert.equal(res.ok, false);
  assert.ok(res.failures.includes("exit_timed_out"));
});

test("rejects missing Vulkan init marker", () => {
  const r = makePassingReport();
  r.guestLog = r.guestLog.replace(/^VK_PROBE_INIT.*\n/m, "");
  const res = evaluateVkBrowserRun(r);
  assert.equal(res.ok, false);
  assert.ok(res.failures.includes("missing_vk_probe_init"));
});

test("rejects missing swapchain marker", () => {
  const r = makePassingReport();
  r.guestLog = r.guestLog.replace(/^VK_PROBE_SWAPCHAIN.*\n/m, "");
  const res = evaluateVkBrowserRun(r);
  assert.equal(res.ok, false);
  assert.ok(res.failures.includes("missing_vk_probe_swapchain"));
});

test("rejects blank/black frame", () => {
  const res = evaluateVkBrowserRun(
    makePassingReport({
      beforeFrame: { width: 256, height: 256, rgb: [0, 0, 0], black: 1.0, mean: 0.0 },
    }),
  );
  assert.equal(res.ok, false);
  assert.ok(res.failures.includes("before_frame_missing_or_blank"));
});

test("rejects identical before/after frames (no click pixel transition)", () => {
  const res = evaluateVkBrowserRun(
    makePassingReport({
      afterFrame: { width: 256, height: 256, rgb: [24, 96, 224], black: 0.0, mean: 114.7 },
    }),
  );
  assert.equal(res.ok, false);
  assert.ok(res.failures.includes("after_rgb_mismatch:24,96,224"));
  assert.ok(res.failures.includes("click_color_delta_too_small"));
});

test("rejects wrong post-click shader color", () => {
  const res = evaluateVkBrowserRun(
    makePassingReport({
      afterFrame: { width: 256, height: 256, rgb: [200, 200, 200], black: 0.0, mean: 200.0 },
    }),
  );
  assert.equal(res.ok, false);
  assert.ok(res.failures.includes("after_rgb_mismatch:200,200,200"));
});

test("rejects empty capture-shaders output and refusals", () => {
  const res1 = evaluateVkBrowserRun(makePassingReport({ captureShaders: { refusals: 0, shaders: [] } }));
  assert.equal(res1.ok, false);
  assert.ok(res1.failures.includes("insufficient_captured_shaders:0<2"));

  const r2 = makePassingReport();
  r2.captureShaders = { refusals: 1, shaders: r2.captureShaders.shaders };
  const res2 = evaluateVkBrowserRun(r2);
  assert.equal(res2.ok, false);
  assert.ok(res2.failures.includes("shader_refusals:1"));
});

test("rejects missing Wayland externalImage commits and null resolves", () => {
  const res = evaluateVkBrowserRun(
    makePassingReport({ wayland: { externalCommits: 0, resolves: 1, nulls: 1, errors: ["lost"] } }),
  );
  assert.equal(res.ok, false);
  assert.ok(res.failures.includes("wayland_no_external_commits"));
  assert.ok(res.failures.includes("wayland_null_resolves:1"));
  assert.ok(res.failures.includes("wayland_errors_present"));
});
