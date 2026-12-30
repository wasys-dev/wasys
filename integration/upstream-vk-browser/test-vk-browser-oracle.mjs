// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { countCaptureShaderRefusals, evaluateVkBrowserRun } from "./vk-browser-oracle.mjs";

function makePassingReport(overrides = {}) {
  const base = {
    exit: { timedOut: false, code: 0, clean: true },
    rendererInfo: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))",
    guestLog: [
      'VK_PROBE_INIT api=1.2.314 device="kwvk WebGPU" vendor=0x0000 device_id=0x0000 type=4',
      "VK_PROBE_SWAPCHAIN ok=1 width=256 height=256 images=2 format=44",
      "VK_PROBE_GEOMETRY mode=indexed_vertex vertices=4 indices=6 bg_rgb=24,32,48 before_rgb=24,144,232 after_rgb=232,144,24",
      "VK_PROBE_SHADERS count=2 vert=probe.vert.spv frag=probe.frag.spv",
      "VK_PROBE_FRAME idx=0 phase=before bg_rgb=24,32,48 fg_rgb=24,144,232",
      "VK_PROBE_CLICK state=1 x=128.0 y=128.0",
      "VK_PROBE_FRAME idx=4 phase=after bg_rgb=24,32,48 fg_rgb=232,144,24",
      "VK_PROBE_TIMING frames=9 first_frame_ms=42.50 p50_ms=8.10 p95_ms=14.20",
      "VK_PROBE_EXIT status=0 frames=9 clicked=1 clean=1",
    ].join("\n"),
    wayland: { externalCommits: 9, resolves: 9, nulls: 0, errors: [] },
    beforeFrame: { width: 256, height: 256, colours: 2, bgRgb: [24, 32, 48], fgRgb: [24, 144, 232], black: 0.0, mean: 60.0 },
    afterFrame: { width: 256, height: 256, colours: 2, bgRgb: [24, 32, 48], fgRgb: [232, 144, 24], black: 0.0, mean: 65.0 },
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

test("passes valid SwiftShader run with telemetry and perfClaimAllowed=false", () => {
  const res = evaluateVkBrowserRun(makePassingReport());
  assert.equal(res.ok, true);
  assert.deepEqual(res.failures, []);
  assert.equal(res.apiVersion, "1.2.314");
  assert.equal(res.rendererClass, "swiftshader_functional_only");
  assert.equal(res.perfClaimAllowed, false);
  assert.equal(res.firstFrameMs, 42.5);
  assert.equal(res.frameP50Ms, 8.1);
  assert.equal(res.frameP95Ms, 14.2);
  assert.equal(res.audioStatus, "not_requested");
});

test("passes valid hardware GPU run with audio sample check", () => {
  const res = evaluateVkBrowserRun(
    makePassingReport({
      rendererInfo: "NVIDIA GeForce RTX 4090",
      audio: { capturedSamples: 4096, nonZeroSamples: 3800, underruns: 0 },
    }),
    { requireAudio: true },
  );
  assert.equal(res.ok, true);
  assert.equal(res.rendererClass, "hardware_gpu");
  assert.equal(res.audioStatus, "pass");
  assert.equal(res.perfClaimAllowed, false);
});

test("rejects missing indexed/vertex geometry marker", () => {
  const r = makePassingReport();
  r.guestLog = r.guestLog.replace(/^VK_PROBE_GEOMETRY.*\n/m, "");
  const res = evaluateVkBrowserRun(r);
  assert.equal(res.ok, false);
  assert.ok(res.failures.includes("missing_indexed_vertex_geometry_marker"));
});

test("rejects uniform solid screen (geometry contrast failure)", () => {
  const res = evaluateVkBrowserRun(
    makePassingReport({
      beforeFrame: { width: 256, height: 256, colours: 1, bgRgb: [24, 144, 232], fgRgb: [24, 144, 232], black: 0.0, mean: 133.0 },
    }),
  );
  assert.equal(res.ok, false);
  assert.ok(res.failures.includes("before_uniform_solid_screen"));
  assert.ok(res.failures.includes("before_no_geometry_contrast"));
});

test("rejects audio missing, silent, and underrun when requireAudio=true", () => {
  const m = evaluateVkBrowserRun(makePassingReport(), { requireAudio: true });
  assert.equal(m.ok, false);
  assert.equal(m.audioStatus, "missing");
  assert.ok(m.failures.includes("audio_samples_missing"));

  const s = evaluateVkBrowserRun(
    makePassingReport({ audio: { capturedSamples: 1024, nonZeroSamples: 0, underruns: 0 } }),
    { requireAudio: true },
  );
  assert.equal(s.ok, false);
  assert.equal(s.audioStatus, "silent");
  assert.ok(s.failures.includes("audio_samples_silent"));

  const u = evaluateVkBrowserRun(
    makePassingReport({ audio: { capturedSamples: 1024, nonZeroSamples: 500, underruns: 3 } }),
    { requireAudio: true, maxUnderruns: 0 },
  );
  assert.equal(u.ok, false);
  assert.equal(u.audioStatus, "underrun");
  assert.ok(u.failures.includes("audio_underruns:3>0"));
});

test("rejects timeout exit, blank frame, no-click delta, shader refusals, and wayland nulls", () => {
  assert.ok(evaluateVkBrowserRun(makePassingReport({ exit: { timedOut: true, code: 0, clean: true } })).failures.includes("exit_timed_out"));
  assert.ok(evaluateVkBrowserRun(makePassingReport({ beforeFrame: { width: 256, height: 256, colours: 1, bgRgb: [0, 0, 0], fgRgb: [0, 0, 0], black: 1.0, mean: 0.0 } })).failures.includes("before_frame_missing_or_blank"));
  assert.ok(evaluateVkBrowserRun(makePassingReport({ afterFrame: { width: 256, height: 256, colours: 2, bgRgb: [24, 32, 48], fgRgb: [24, 144, 232], black: 0.0, mean: 60.0 } })).failures.includes("click_color_delta_too_small"));
  assert.ok(evaluateVkBrowserRun(makePassingReport({ captureShaders: { refusals: 1, refusalFiles: ["shader-fail-1.spv", "shader-fail-1.json"] } })).failures.includes("shader_refusals:1"));
  assert.ok(evaluateVkBrowserRun(makePassingReport({ stats: { renderer: { pipelines: 0 } } })).failures.includes("no_vk_pipelines_created"));
  const fewGuest = makePassingReport();
  fewGuest.guestLog = fewGuest.guestLog.replace("VK_PROBE_SHADERS count=2", "VK_PROBE_SHADERS count=1");
  assert.ok(evaluateVkBrowserRun(fewGuest).failures.includes("insufficient_guest_shaders:1<2"));
  assert.ok(evaluateVkBrowserRun(makePassingReport({ wayland: { externalCommits: 0, resolves: 1, nulls: 1, errors: ["lost"] } })).failures.includes("wayland_null_resolves:1"));
});

test("accepts empty --capture-shaders dir (refusals=0) per unkernel@3aa13b15 semantics", () => {
  const dir = mkdtempSync(join(tmpdir(), "vk-cap-"));
  try {
    const empty = countCaptureShaderRefusals(dir);
    assert.deepEqual(empty, { refusals: 0, refusalFiles: [] });
    const passRes = evaluateVkBrowserRun(makePassingReport({
      captureShaders: empty,
      stats: { renderer: { pipelines: 1, draws: 4, submits: 4 } },
    }));
    assert.equal(passRes.ok, true);
    assert.equal(passRes.shaderCount, 2);
    assert.equal(passRes.shaderRefusals, 0);
    assert.equal(passRes.rendererPipelines, 1);

    writeFileSync(join(dir, "shader-fail-1.spv"), Buffer.from("spv"));
    writeFileSync(join(dir, "shader-fail-1.json"), "{}");
    const bad = countCaptureShaderRefusals(dir);
    assert.equal(bad.refusals, 1);
    const failRes = evaluateVkBrowserRun(makePassingReport({ captureShaders: bad }));
    assert.equal(failRes.ok, false);
    assert.ok(failRes.failures.includes("shader_refusals:1"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
