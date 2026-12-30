// SPDX-License-Identifier: MIT
// Contract test against read-only pithings/unkernel @ 3aa13b15 verifying
// --capture-shaders is strictly refusal-only (shader-fail-N.{spv,json,wgsl}):
//   - empty out dir (refusals=0) + VK_PROBE_SHADERS count=2 -> PASS
//   - out dir containing shader-fail-1.* (refusals=1) -> FAIL
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { countCaptureShaderRefusals, evaluateVkBrowserRun } from "./vk-browser-oracle.mjs";

const unkernelDir = process.env.UNKERNEL_DIR;
if (!unkernelDir) {
  throw new Error("UNKERNEL_DIR must point to read-only unkernel@3aa13b15 checkout");
}

function baseReport(captureShaders) {
  return {
    exit: { timedOut: false, code: 0, clean: true },
    rendererInfo: "SwiftShader Device (Subzero)",
    guestLog: [
      'VK_PROBE_INIT api=1.2.314 device="kwvk WebGPU" vendor=0x0000 device_id=0x0000 type=4',
      "VK_PROBE_SWAPCHAIN ok=1 width=256 height=256 images=2 format=44",
      "VK_PROBE_GEOMETRY mode=indexed_vertex vertices=4 indices=6 bg_rgb=24,32,48 before_rgb=24,144,232 after_rgb=232,144,24",
      "VK_PROBE_SHADERS count=2 vert=probe.vert.spv frag=probe.frag.spv",
      "VK_PROBE_FRAME idx=0 phase=before bg_rgb=24,32,48 fg_rgb=24,144,232",
      "VK_PROBE_CLICK state=1 x=128.0 y=128.0",
      "VK_PROBE_FRAME idx=3 phase=after bg_rgb=24,32,48 fg_rgb=232,144,24",
      "VK_PROBE_TIMING frames=8 first_frame_ms=35.00 p50_ms=7.50 p95_ms=12.00",
      "VK_PROBE_EXIT status=0 frames=8 clicked=1 clean=1",
    ].join("\n"),
    wayland: { externalCommits: 8, resolves: 8, nulls: 0, errors: [] },
    beforeFrame: { width: 256, height: 256, colours: 2, bgRgb: [24, 32, 48], fgRgb: [24, 144, 232], black: 0.0, mean: 60.0 },
    afterFrame: { width: 256, height: 256, colours: 2, bgRgb: [24, 32, 48], fgRgb: [232, 144, 24], black: 0.0, mean: 65.0 },
    captureShaders,
    stats: { renderer: { pipelines: 1, draws: 8, submits: 8 } },
  };
}

test("unkernel@3aa13b15 --capture-shaders emits shader-fail-N dumps only on refusal", () => {
  const checkMjs = readFileSync(join(unkernelDir, "test/vk/x86-game-check.mjs"), "utf8");
  const pageJs = readFileSync(join(unkernelDir, "test/vk/x86-game-page.js"), "utf8");
  assert.match(checkMjs, /--capture-shaders writes every shader the translator or the WGSL compiler/);
  assert.match(checkMjs, /shader-fail-N\.spv/);
  assert.match(checkMjs, /pipelines \$\{r\.pipelines\}/);
  assert.match(pageJs, /globalThis\.KWVK_CAPTURE\s*=/);
  assert.match(pageJs, /const name = `shader-fail-\$\{seen\.size\}`/);
});

test("oracle accepts empty capture-shaders dir and rejects shader-fail-N dump", () => {
  const dir = mkdtempSync(join(tmpdir(), "kw-cap-contract-"));
  try {
    const empty = countCaptureShaderRefusals(dir);
    assert.equal(empty.refusals, 0);
    const pass = evaluateVkBrowserRun(baseReport(empty));
    assert.equal(pass.ok, true);
    assert.equal(pass.shaderRefusals, 0);
    assert.equal(pass.shaderCount, 2);

    writeFileSync(join(dir, "shader-fail-1.spv"), Buffer.from("bad"));
    writeFileSync(join(dir, "shader-fail-1.json"), JSON.stringify({ error: "unsupported" }));
    writeFileSync(join(dir, "shader-fail-1.wgsl"), "// invalid");
    const dirty = countCaptureShaderRefusals(dir);
    assert.equal(dirty.refusals, 1);
    const fail = evaluateVkBrowserRun(baseReport(dirty));
    assert.equal(fail.ok, false);
    assert.ok(fail.failures.includes("shader_refusals:1"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
