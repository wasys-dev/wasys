// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  SOUND_FORMAT_S16_LE,
  SOUND_FORMAT_U8,
  buildGameCheckArgs,
  createSoundTapSink,
  loadAndVerifyBundleManifest,
  runDualBrowserCheck,
} from "./vk-browser-driver.mjs";

function goodAttempt(leakedProcesses = 0, leakedPages = 0) {
  return {
    leakedProcesses,
    leakedPages,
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
    },
  };
}

function sha(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

test("buildGameCheckArgs targets pinned unkernel x86-game-check.mjs --wayland --click --capture-shaders", () => {
  const args = buildGameCheckArgs({ kernel: "/b/unkernel.wasm", disk: "/b/x86-root.ext4", outDir: "/tmp/o" });
  assert.ok(args.includes("--wayland"));
  assert.ok(args.includes("--capture-shaders"));
  assert.ok(args.includes("--click"));
  assert.ok(args.includes("/game/vk_wayland_probe"));
});

test("dual clean shutdown PASS when both runs succeed with zero leaks", async () => {
  const res = await runDualBrowserCheck(
    { kernel: "/b/unkernel.wasm", disk: "/b/x86-root.ext4" },
    async () => goodAttempt(0, 0),
  );
  assert.equal(res.ok, true);
  assert.equal(res.dualShutdownOk, true);
  assert.equal(res.rendererClass, "swiftshader_functional_only");
  assert.equal(res.perfClaimAllowed, false);
  assert.equal(res.runs.length, 2);
});

test("dual clean shutdown FAILS when run 1 passes and run 2 hangs/times out", async () => {
  const res = await runDualBrowserCheck(
    { kernel: "/b/unkernel.wasm", disk: "/b/x86-root.ext4" },
    async (idx) => {
      const a = goodAttempt();
      if (idx === 2) a.report.exit = { timedOut: true, code: null, clean: false };
      return a;
    },
  );
  assert.equal(res.ok, false);
  assert.equal(res.dualShutdownOk, false);
  assert.ok(res.failures.includes("dual_shutdown_failed:run2"));
  assert.ok(res.failures.includes("run2:exit_timed_out"));
});

test("dual clean shutdown FAILS when run 2 leaks a process or page", async () => {
  const res = await runDualBrowserCheck(
    { kernel: "/b/unkernel.wasm", disk: "/b/x86-root.ext4" },
    async (idx) => (idx === 2 ? goodAttempt(1, 2) : goodAttempt(0, 0)),
  );
  assert.equal(res.ok, false);
  assert.ok(res.failures.includes("run2:leaked_processes:1"));
  assert.ok(res.failures.includes("run2:leaked_pages:2"));
});

test("createSoundTapSink tracks S16_LE and U8 PCM samples, non-zeros, and worklet underruns", () => {
  const tap = createSoundTapSink();
  const s16 = new Uint8Array(8);
  const dv = new DataView(s16.buffer);
  dv.setInt16(0, 0, true);
  dv.setInt16(2, 1200, true);
  dv.setInt16(4, -900, true);
  dv.setInt16(6, 0, true);
  tap.onState({ open: true, playing: true, format: null }, "start");
  tap.onChunk({ format: { rate: 48000, channels: 2, format: SOUND_FORMAT_S16_LE, frameBytes: 4 }, data: s16, frames: 2 });
  tap.onChunk({ format: { rate: 48000, channels: 1, format: SOUND_FORMAT_U8, frameBytes: 1 }, data: new Uint8Array([128, 200]), frames: 2 });
  tap.reportWorkletStats({ underruns: 0, dropped: 1 });
  const t = tap.getTelemetry();
  assert.equal(t.capturedSamples, 6);
  assert.equal(t.nonZeroSamples, 3);
  assert.equal(t.chunks, 2);
  assert.equal(t.underruns, 0);
  assert.equal(t.dropped, 1);
  assert.deepEqual(t.events, ["start"]);
});

test("loadAndVerifyBundleManifest verifies SHA-256 and rejects mismatch or missing file", () => {
  const dir = mkdtempSync(join(tmpdir(), "vk-man-"));
  try {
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
      const content = Buffer.from(`fixture-${k}`);
      writeFileSync(join(dir, f), content);
      manifest[k] = { path: f, sha256: sha(content) };
    }
    const mp = join(dir, "vk-bundle-manifest.json");
    writeFileSync(mp, JSON.stringify(manifest));

    const loaded = loadAndVerifyBundleManifest(mp);
    assert.equal(loaded.kernel, join(dir, "unkernel.wasm"));
    assert.equal(loaded.verifiedHashes.frag, sha(Buffer.from("fixture-frag")));
    const args = buildGameCheckArgs({ bundleManifest: mp });
    assert.ok(args.includes(join(dir, "unkernel.wasm")));
    assert.ok(args.includes(join(dir, "x86-root.ext4")));

    // Tamper hash -> MUST throw
    manifest.disk.sha256 = "0".repeat(64);
    writeFileSync(mp, JSON.stringify(manifest));
    assert.throws(() => loadAndVerifyBundleManifest(mp), /sha256 mismatch/);

    // Missing file -> MUST throw
    manifest.disk.path = "missing.ext4";
    writeFileSync(mp, JSON.stringify(manifest));
    assert.throws(() => loadAndVerifyBundleManifest(mp), /missing on disk/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
