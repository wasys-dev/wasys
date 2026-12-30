// SPDX-License-Identifier: MIT
// Contract test for C3 live-bundle integration entrypoint (run-vk-live-bundle.mjs)
// against read-only pithings/unkernel @ 3aa13b15 checkout.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createSoundTapOverlay,
  parseCliArgs,
  runLiveBundle,
} from "./run-vk-live-bundle.mjs";

const unkernelDir = process.env.UNKERNEL_DIR;
if (!unkernelDir) {
  throw new Error("UNKERNEL_DIR must point to read-only unkernel@3aa13b15 checkout");
}

function sha(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function makeFixtureManifest(dir) {
  const names = {
    kernel: "unkernel.wasm",
    naga: "kwvk-naga.wasm",
    disk: "x86-root.ext4",
    probe: "vk_wayland_probe",
    vert: "probe.vert.spv",
    frag: "probe.frag.spv",
  };
  const manifest = {};
  for (const [k, f] of Object.entries(names)) {
    const content = Buffer.from(`c3-fixture-${k}`);
    writeFileSync(join(dir, f), content);
    manifest[k] = { path: f, sha256: sha(content) };
  }
  const mp = join(dir, "vk-bundle-manifest.json");
  writeFileSync(mp, JSON.stringify(manifest));
  return mp;
}

test("parseCliArgs parses bundle manifest, unkernel dir, sound tap, and dry-run", () => {
  const opts = parseCliArgs([
    "--bundle-manifest", "/m.json",
    "--unkernel-dir", "/u",
    "--out-dir", "/o",
    "--enable-sound-tap",
    "--dry-run",
  ]);
  assert.equal(opts.bundleManifest, "/m.json");
  assert.equal(opts.unkernelDir, "/u");
  assert.equal(opts.outDir, "/o");
  assert.equal(opts.enableSoundTap, true);
  assert.equal(opts.dryRun, true);
});

test("createSoundTapOverlay patches temp copy and leaves unkernel@3aa13b15 untouched", () => {
  const srcPath = join(unkernelDir, "test/vk/x86-game-page.js");
  const before = sha(readFileSync(srcPath));
  const ov = createSoundTapOverlay(unkernelDir);
  try {
    assert.equal(ov.originalSha256, before);
    assert.notEqual(ov.patchedSha256, before);
    const patched = readFileSync(ov.patchedPagePath, "utf8");
    assert.match(patched, /sound:\s*__kwAudioTap/);
    assert.match(patched, /audio:\s*__kwAudioTap\.getTelemetry\(\)/);
    assert.equal(sha(readFileSync(srcPath)), before);
  } finally {
    ov.cleanup();
  }
  assert.equal(sha(readFileSync(srcPath)), before);
});

test("runLiveBundle --dry-run chains manifest verification, sound-tap overlay, and 2-run plan", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vk-live-bundle-"));
  try {
    const mp = makeFixtureManifest(dir);
    const res = await runLiveBundle({
      bundleManifest: mp,
      unkernelDir,
      outDir: join(dir, "out"),
      enableSoundTap: true,
      dryRun: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.mode, "dry_run");
    assert.equal(res.enableSoundTap, true);
    assert.equal(res.overlay.unkernelUntouched, true);
    assert.equal(res.plan.length, 2);
    assert.ok(res.plan[0].args.includes("--wayland"));
    assert.ok(res.plan[0].args.includes("--capture-shaders"));
    assert.ok(res.plan[0].args.includes(join(dir, "out/run-1")));
    assert.ok(res.plan[1].args.includes(join(dir, "out/run-2")));
    assert.equal(typeof res.verifiedHashes.kernel, "string");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runLiveBundle live mode enforces dual shutdown and requireAudio when sound tap enabled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vk-live-run-"));
  try {
    const mp = makeFixtureManifest(dir);
    const mockSpawn = async () => ({
      leakedProcesses: 0,
      leakedPages: 0,
      report: {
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
        captureShaders: {
          refusals: 0,
          shaders: [
            { stage: "vertex", wgsl: "@vertex fn main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }" },
            { stage: "fragment", wgsl: "@fragment fn main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }" },
          ],
        },
        audio: { capturedSamples: 9600, nonZeroSamples: 9600, underruns: 0, dropped: 0 },
      },
    });
    const res = await runLiveBundle(
      { bundleManifest: mp, unkernelDir, enableSoundTap: true, dryRun: false },
      mockSpawn,
    );
    assert.equal(res.ok, true);
    assert.equal(res.dualShutdownOk, true);
    assert.equal(res.perfClaimAllowed, false);
    assert.equal(res.runs[0].audioStatus, "pass");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
