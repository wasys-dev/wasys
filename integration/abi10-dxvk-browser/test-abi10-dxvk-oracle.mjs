// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  PINNED_DXVK_SHA256,
  PINNED_DXVK_VERSION,
  PINNED_UNKERNEL_ABI,
  PINNED_UNKERNEL_SHA,
  loadAndVerifyAbi10Manifest,
  validateAbi10ManifestObject,
} from "./abi10-dxvk-manifest.mjs";
import {
  buildBrowserCheckArgs,
  countCaptureShaderRefusals,
  evaluateAbi10DxvkRun,
  runDualAbi10DxvkCheck,
} from "./abi10-dxvk-oracle.mjs";

const H = "a".repeat(64);

function makeManifest(overrides = {}) {
  return {
    abi: PINNED_UNKERNEL_ABI,
    unkernelPin: PINNED_UNKERNEL_SHA,
    guestArch: "x86_64",
    flavour: "wow64",
    dxvkVersion: PINNED_DXVK_VERSION,
    dxvkSha256: PINNED_DXVK_SHA256,
    assets: {
      kernel: { path: "unkernel.wasm", sha256: H, abi: 10 },
      naga: { path: "kwvk-naga.wasm", sha256: H, abi: 10 },
      debianErofs: { path: "debian.erofs", sha256: H, abi: 10 },
      wineData: { path: "wine-data.img", sha256: H, abi: 10 },
      wineOpt: { path: "wine-opt.ext4", sha256: H, abi: 10 },
      icd: { path: "libvulkan_kw.so", sha256: H, abi: 10, arch: "x86_64" },
    },
    ...overrides,
  };
}

function makeReport(overrides = {}) {
  return {
    abi: PINNED_UNKERNEL_ABI,
    unkernelPin: PINNED_UNKERNEL_SHA,
    guestArch: "x86_64",
    dxvkVersion: PINNED_DXVK_VERSION,
    rendererInfo: "SwiftShader Device (Subzero)",
    exit: { timedOut: false, code: 0, clean: true },
    vk: { stats: { renderer: { errors: 0, lost: 0, pipelines: 2, draws: 120 } } },
    captureShaders: { refusals: 0, refusalFiles: [] },
    stages: [
      {
        name: "d3d9dxvk",
        exitCode: 0,
        dxvkVersion: "1.10.3",
        pixels: { width: 256, height: 256, cornerRgb: [32, 48, 80], colours: 64, offBgPixels: 16000, changedPixels: 4200 },
        frames60Pass: true,
        closeOnEscape: true,
      },
      {
        name: "d3d11dxvk",
        exitCode: 0,
        dxvkVersion: "1.10.3",
        pixels: { width: 256, height: 256, cornerRgb: [32, 48, 80], colours: 64, offBgPixels: 16000, changedPixels: 4500 },
        frames60Pass: true,
        closeOnEscape: true,
      },
    ],
    firstFrameMs: 120.5,
    frameP50Ms: 12.1,
    frameP95Ms: 18.4,
    ...overrides,
  };
}

test("passes valid x86_64 wow64 and arm64_fex_ge_proton manifests + dual clean close", async () => {
  const m64 = makeManifest();
  const r64 = await runDualAbi10DxvkCheck(m64, async () => ({
    leakedProcesses: 0,
    leakedPages: 0,
    report: makeReport(),
  }), { requireFrames60: true });
  assert.equal(r64.ok, true);
  assert.equal(r64.dualShutdownOk, true);
  assert.equal(r64.rendererClass, "swiftshader_functional_only");
  assert.equal(r64.perfClaimAllowed, false);
  assert.equal(r64.runs[0].cpuPath, "kwemu_x86");

  const mArm = makeManifest({
    guestArch: "arm64_fex_ge_proton",
    flavour: "proton-arm64",
    assets: { ...m64.assets, icd: { path: "libvulkan_kw.so", sha256: H, abi: 10, arch: "arm64" } },
  });
  assert.equal(validateAbi10ManifestObject(mArm).ok, true);
  const rArm = evaluateAbi10DxvkRun(makeReport({ guestArch: "arm64_fex_ge_proton" }), mArm);
  assert.equal(rArm.ok, true);
  assert.ok(buildBrowserCheckArgs(mArm).includes("proton-arm64"));
});

test("rejects ABI 9/10 mixing and forbidden 3aa13b15 pin", () => {
  const badAbi = validateAbi10ManifestObject(makeManifest({ abi: 9 }));
  assert.equal(badAbi.ok, false);
  assert.ok(badAbi.errors.some((e) => e.startsWith("abi_mismatch")));

  const badPin = validateAbi10ManifestObject(makeManifest({ unkernelPin: "3aa13b15fb25da369d3ce861cd1b6f6ae491624d" }));
  assert.equal(badPin.ok, false);
  assert.ok(badPin.errors.some((e) => e.startsWith("forbidden_abi9_unkernel_pin")));

  const mMix = makeManifest();
  mMix.assets.kernel.abi = 9;
  const badMix = validateAbi10ManifestObject(mMix);
  assert.equal(badMix.ok, false);
  assert.ok(badMix.errors.some((e) => e.startsWith("asset_abi_mix:kernel")));
});

test("rejects x86_64 vs arm64_fex_ge_proton confusion and debian-arm64 DXVK", () => {
  const bad1 = validateAbi10ManifestObject(makeManifest({ guestArch: "x86_64", flavour: "proton-arm64" }));
  assert.equal(bad1.ok, false);
  assert.ok(bad1.errors.some((e) => e.startsWith("arch_flavour_mismatch")));

  const bad2 = validateAbi10ManifestObject(makeManifest({ guestArch: "arm64_fex_ge_proton", flavour: "wow64" }));
  assert.equal(bad2.ok, false);
  assert.ok(bad2.errors.some((e) => e.startsWith("arch_flavour_mismatch")));

  const bad3 = validateAbi10ManifestObject(makeManifest({ guestArch: "arm64_fex_ge_proton", flavour: "debian-arm64" }));
  assert.equal(bad3.ok, false);
  assert.ok(bad3.errors.includes("flavour_debian_arm64_cannot_load_dxvk"));

  const mIcd = makeManifest();
  mIcd.assets.icd.arch = "arm64";
  assert.ok(validateAbi10ManifestObject(mIcd).errors.some((e) => e.startsWith("icd_arch_mismatch")));

  const badRunArch = evaluateAbi10DxvkRun(makeReport({ guestArch: "arm64_fex_ge_proton" }), makeManifest());
  assert.equal(badRunArch.ok, false);
  assert.ok(badRunArch.failures.some((e) => e.startsWith("run_guest_arch_mismatch")));
});

test("rejects DXVK 2.x/3.x, wrong stage order, missing D3D9/D3D11, blank pixels, unchanged delta, shader refusal", () => {
  assert.ok(validateAbi10ManifestObject(makeManifest({ dxvkVersion: "2.7.1" })).errors.some((e) => e.startsWith("unsupported_dxvk_version")));

  const rep = makeReport();
  rep.stages = [rep.stages[1], rep.stages[0]];
  assert.ok(evaluateAbi10DxvkRun(rep, makeManifest()).failures.includes("wrong_stage_order:d3d11dxvk_before_d3d9dxvk"));

  const only9 = makeReport();
  only9.stages = [only9.stages[0]];
  assert.ok(evaluateAbi10DxvkRun(only9, makeManifest()).failures.includes("missing_stage:d3d11dxvk"));

  const blank = makeReport();
  blank.stages[0].pixels = { width: 256, height: 256, cornerRgb: [0, 0, 0], colours: 1, offBgPixels: 0, changedPixels: 0 };
  const bf = evaluateAbi10DxvkRun(blank, makeManifest()).failures;
  assert.ok(bf.some((f) => f.startsWith("d3d9dxvk:corner_rgb_mismatch")));
  assert.ok(bf.some((f) => f.startsWith("d3d9dxvk:insufficient_colours")));
  assert.ok(bf.some((f) => f.startsWith("d3d9dxvk:blank_or_flat_frame")));
  assert.ok(bf.some((f) => f.startsWith("d3d9dxvk:animation_delta_too_small")));

  const dir = mkdtempSync(join(tmpdir(), "abi10-cap-"));
  try {
    assert.equal(countCaptureShaderRefusals(dir).refusals, 0);
    writeFileSync(join(dir, "shader-fail-1.spv"), Buffer.from("x"));
    writeFileSync(join(dir, "shader-fail-1.json"), "{}");
    const dirty = countCaptureShaderRefusals(dir);
    assert.equal(dirty.refusals, 1);
    assert.ok(evaluateAbi10DxvkRun(makeReport({ captureShaders: dirty }), makeManifest()).failures.includes("shader_refusals:1"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects Run-2 hang/timeout and leaked process/page", async () => {
  const res = await runDualAbi10DxvkCheck(makeManifest(), async (idx) => ({
    leakedProcesses: idx === 2 ? 1 : 0,
    leakedPages: idx === 2 ? 1 : 0,
    report: idx === 2 ? makeReport({ exit: { timedOut: true, code: null, clean: false } }) : makeReport(),
  }));
  assert.equal(res.ok, false);
  assert.equal(res.dualShutdownOk, false);
  assert.ok(res.failures.includes("run2:exit_timed_out"));
  assert.ok(res.failures.includes("run2:leaked_processes:1"));
  assert.ok(res.failures.includes("run2:leaked_pages:1"));
});

test("loadAndVerifyAbi10Manifest checks SHA-256 on disk and rejects tamper", () => {
  const dir = mkdtempSync(join(tmpdir(), "abi10-man-"));
  try {
    const sha = (b) => createHash("sha256").update(b).digest("hex");
    const files = {
      kernel: "unkernel.wasm",
      naga: "kwvk-naga.wasm",
      debianErofs: "debian.erofs",
      wineData: "wine-data.img",
      wineOpt: "wine-opt.ext4",
      icd: "libvulkan_kw.so",
    };
    const assets = {};
    for (const [k, f] of Object.entries(files)) {
      const buf = Buffer.from(`abi10-${k}`);
      writeFileSync(join(dir, f), buf);
      assets[k] = { path: f, sha256: sha(buf), abi: 10, ...(k === "icd" ? { arch: "x86_64" } : {}) };
    }
    const mp = join(dir, "abi10-bundle-manifest.json");
    writeFileSync(mp, JSON.stringify(makeManifest({ assets })));
    const loaded = loadAndVerifyAbi10Manifest(mp);
    assert.equal(loaded.abi, 10);
    assert.equal(loaded.guestArch, "x86_64");

    assets.kernel.sha256 = "0".repeat(64);
    writeFileSync(mp, JSON.stringify(makeManifest({ assets })));
    assert.throws(() => loadAndVerifyAbi10Manifest(mp), /sha256 mismatch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects FL11_0 + exit=0 alone when draws=0, pipeline refused, or cpuArtifact mismatched (#7018)", () => {
  const zeroDraws = evaluateAbi10DxvkRun(
    makeReport({ vk: { stats: { renderer: { errors: 0, lost: 0, pipelines: 1, draws: 0 } } } }),
    makeManifest(),
  );
  assert.equal(zeroDraws.ok, false);
  assert.ok(zeroDraws.failures.includes("missing_draws:0"));

  const refusedPipe = evaluateAbi10DxvkRun(
    makeReport({ pageLog: "[vk] kwvk: refused pipeline 42: geometry shaders are unsupported" }),
    makeManifest(),
  );
  assert.equal(refusedPipe.ok, false);
  assert.ok(refusedPipe.failures.includes("unsupported_pipeline_detected:1"));
  assert.equal(refusedPipe.unsupportedPipelineLogs.length, 1);

  const goodCpu = validateAbi10ManifestObject(makeManifest({
    cpuArtifact: {
      abi: 10,
      profile: "up",
      unkernelPin: PINNED_UNKERNEL_SHA,
      kernel32Sha256: H,
      kernel64Sha256: H,
    },
  }));
  assert.equal(goodCpu.ok, true);

  const badCpu = validateAbi10ManifestObject(makeManifest({
    cpuArtifact: {
      abi: 9,
      profile: "down",
      unkernelPin: PINNED_UNKERNEL_SHA,
      kernel32Sha256: H,
      kernel64Sha256: H,
    },
  }));
  assert.equal(badCpu.ok, false);
  assert.ok(badCpu.errors.some((e) => e.startsWith("cpu_artifact_abi_mismatch")));
  assert.ok(badCpu.errors.some((e) => e.startsWith("cpu_artifact_profile_mismatch")));
});
