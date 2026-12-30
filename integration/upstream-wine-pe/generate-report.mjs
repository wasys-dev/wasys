#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const parseKvLine = (line) => {
  const out = {};
  for (const tok of line.trim().split(/\s+/).slice(1)) {
    const eq = tok.indexOf("=");
    if (eq > 0) out[tok.slice(0, eq)] = tok.slice(eq + 1);
  }
  return out;
};

const findOne = (text, prefix) => {
  const lines = text.split("\n").map((l) => l.replaceAll("\r", "")).filter((l) => l.startsWith(prefix));
  assert.equal(lines.length, 1, `expected exactly one '${prefix}' line (got ${lines.length})`);
  return lines[0];
};

const findAll = (text, prefix) =>
  text.split("\n").map((l) => l.replaceAll("\r", "")).filter((l) => l.startsWith(prefix));

export function buildWinePeBaselineReport({
  headlessText,
  guiText,
  vkDrawText = null,
  peSha256,
  peMachine,
  peImports,
  hostArch,
  wineVersionBanner,
  virtualTraceLines = 0,
}) {
  assert.equal(peMachine, "IMAGE_FILE_MACHINE_AMD64", `expected PE32+ x86-64 machine, got ${peMachine}`);
  assert.equal(hostArch, "x86_64", `expected x86_64 CI control host, got ${hostArch}`);

  const hInit = parseKvLine(findOne(headlessText, "WINE_PE_INIT "));
  const hCaps = parseKvLine(findOne(headlessText, "WINE_PE_CAPS "));
  const hExit = parseKvLine(findOne(headlessText, "WINE_PE_EXIT "));
  assert.equal(hInit.machine, "x86_64", "headless init machine mismatch");
  assert.equal(hInit.ptr_bits, "64", "expected 64-bit PE pointers");
  assert.equal(hExit.status, "0", `headless probe exited ${hExit.status}`);

  const gInit = parseKvLine(findOne(guiText, "WINE_PE_INIT "));
  const gVa = parseKvLine(findOne(guiText, "WINE_PE_VA_LIMITS "));
  const gCaps = parseKvLine(findOne(guiText, "WINE_PE_CAPS "));
  const gVkSmokeLine = guiText.split("\n").map((l) => l.replaceAll("\r", "")).find((l) => l.startsWith("WINE_PE_VK_SMOKE "));
  const gVkSmoke = gVkSmokeLine ? parseKvLine(gVkSmokeLine) : null;
  const gAudioLine = guiText.split("\n").map((l) => l.replaceAll("\r", "")).find((l) => l.startsWith("WINE_PE_AUDIO "));
  const gAudio = gAudioLine ? parseKvLine(gAudioLine) : null;
  const gBefore = parseKvLine(findOne(guiText, "WINE_PE_DRAW phase=before "));
  const gAfter = parseKvLine(findOne(guiText, "WINE_PE_DRAW phase=after "));
  const gInput = parseKvLine(findOne(guiText, "WINE_PE_INPUT "));
  const gExit = parseKvLine(findOne(guiText, "WINE_PE_EXIT "));

  assert.equal(gInit.machine, "x86_64", "gui init machine mismatch");
  assert.equal(gExit.status, "0", `gui probe exited ${gExit.status}`);
  assert.equal(gBefore.tri_diff, "1", "before frame must have distinct background vs triangle RGB");
  assert.equal(gAfter.tri_diff, "1", "after frame must have distinct background vs triangle RGB");
  assert.equal(gAfter.click_delta, "1", "click must produce deterministic RGB frame change");
  assert.notEqual(gBefore.bg_rgb, gAfter.bg_rgb, "background RGB must change after click");
  assert.ok(gInput.kind === "lbutton" || gInput.kind === "keydown", `unexpected input kind: ${gInput.kind}`);

  // Guard against spoofed Vulkan capabilities when no Vulkan loader/device exists.
  if (gCaps.vulkan_loader === "0" || gCaps.vk_devices === "0") {
    assert.equal(gCaps.sync2, "-1", "must not spoof sync2 when no Vulkan device exists");
    assert.equal(gCaps.dyn_render, "-1", "must not spoof dyn_render when no Vulkan device exists");
  }

  const reservations = findAll(guiText, "WINE_PE_RESERVE ").map(parseKvLine).map((r) => ({
    label: r.label,
    hint: r.hint,
    base: r.base,
    sizeBytes: Number(r.size),
    ok: r.ok === "1",
    win32Error: Number(r.err),
  }));
  assert.ok(reservations.length >= 4, "expected >= 4 VirtualAlloc reservation probes");

  let vkDrawSummary = null;
  if (vkDrawText) {
    const vb = parseKvLine(findOne(vkDrawText, "WINE_PE_VK_DRAW phase=before "));
    const va = parseKvLine(findOne(vkDrawText, "WINE_PE_VK_DRAW phase=after "));
    const vo = parseKvLine(findOne(vkDrawText, "WINE_PE_VK_DRAW ok="));
    const ve = parseKvLine(findOne(vkDrawText, "WINE_PE_EXIT "));
    assert.equal(vo.ok, "1", `vulkan indexed draw failed: err=${vo.err}`);
    assert.equal(vb.tri_diff, "1", "vulkan before frame must show distinct bg vs quad RGB");
    assert.equal(va.tri_diff, "1", "vulkan after frame must show distinct bg vs quad RGB");
    assert.equal(va.click_delta, "1", "vulkan after frame must show color delta");
    assert.equal(ve.status, "0", `vulkan probe exited ${ve.status}`);
    vkDrawSummary = {
      ok: true,
      vertices: Number(vb.vertices),
      indices: Number(vb.indices),
      readbackBytes: Number(vo.readback_bytes),
      before: { bgRgb: vb.bg_rgb, fgRgb: vb.fg_rgb },
      after: { bgRgb: va.bg_rgb, fgRgb: va.fg_rgb, clickDelta: true },
    };
  }

  return {
    schema: "kwfex-wine-pe-baseline-report/v1",
    scope: "ci_host_linux_x86_64_wine64_control_only",
    perfClaimAllowed: false,
    peBinary: {
      name: "pe_scene_probe.exe",
      sha256: peSha256,
      machine: peMachine,
      imageBase: gInit.image_base,
      imports: peImports,
    },
    native_wine64_pe64_baseline: {
      passed: true,
      hostArch,
      wineVersionBanner,
      ntdllWineVersion: gInit.wine_version,
      reportedOs: gInit.os,
      vaLimits: {
        minApp: gVa.min_app,
        maxApp: gVa.max_app,
        pageSize: Number(gVa.page_size),
        allocGranularity: Number(gVa.alloc_gran),
      },
      virtualAllocReservations: reservations,
      virtualTraceLines,
      window: { width: 320, height: 240, renderer: gBefore.renderer },
      drawBefore: { bgRgb: gBefore.bg_rgb, fgRgb: gBefore.fg_rgb, triDiff: true },
      input: gInput,
      drawAfter: { bgRgb: gAfter.bg_rgb, fgRgb: gAfter.fg_rgb, triDiff: true, clickDelta: true },
      audio: gAudio
        ? {
            winmm: gAudio.winmm === "1",
            devices: Number(gAudio.devs),
            opened: gAudio.opened === "1",
            writtenFrames: Number(gAudio.written_frames),
            acceptedFrames: Number(gAudio.accepted_frames ?? gAudio.written_frames),
            completedFrames: Number(gAudio.completed_frames ?? gAudio.written_frames),
            timedOut: gAudio.timed_out === "1",
            unprepareErr: Number(gAudio.unprepare_err ?? 0),
            closeErr: Number(gAudio.close_err ?? 0),
            queuedLeak: gAudio.queued_leak === "1",
            mmError: Number(gAudio.err),
          }
        : null,
      vulkanSmoke: gVkSmoke
        ? {
            instanceVersion: gVkSmoke.inst_ver,
            deviceOk: gVkSmoke.dev_ok === "1",
            bufferOk: gVkSmoke.buf_ok === "1",
            waitIdleOk: gVkSmoke.wait_ok === "1",
            vkResult: Number(gVkSmoke.err),
          }
        : null,
      vulkanIndexedDraw: vkDrawSummary,
      exitStatus: 0,
      headlessExitStatus: 0,
    },
    graphics_capabilities_and_faults: {
      spoofed: false,
      hostWine64Observed: {
        headless: hCaps,
        gui: gCaps,
      },
      upstreamKwvk3aa13b15ReferenceGaps: {
        apiVersion: "1.2.314",
        manifestApiVersionMismatch: "1.0.314 (vk/icd/build.sh:70, test/vk/x86-root.sh:81)",
        dynamicRendering: "implemented single-layer (multiview viewMask unsupported)",
        synchronization2: "missing in vk/icd/icd.c (dead no-op labels in js/core/vk-exec.ts:1743-1747)",
        dxvk1_10_3: {
          d3d9RequiredMissing: ["geometryShader", "fillModeNonSolid"],
          d3d11RequiredMissing: ["geometryShader", "fillModeNonSolid"],
          featureLevelOrPathDependent: ["logicOp", "vertexPipelineStoresAndAtomics"],
          sourceRefs: [
            "src/d3d9/d3d9_device.cpp:3895,3910,3919",
            "src/d3d11/d3d11_device.cpp:1933,1961,1983,2005-08",
          ],
        },
        dxvk2_x: "hard-blocked (missing Vulkan 1.3, synchronization2, robustness2, EDS2/3, geometryShader, fillModeNonSolid)",
        vkd3dProton: "hard-blocked (bufferDeviceAddress=0, descriptorIndexing=0, shaderInt64=0, no sync2)",
        firstMilestoneWithoutDxvk: "native Wine64 window + 64-bit PE OpenGL or Vulkan draw",
      },
    },
    wow64_isolated_gaps: {
      status: "deferred_isolated_from_pe64",
      gaps: [
        "32-bit PE (PE32/i386) userland libraries (libc6:i386, libvulkan1:i386, libgl1:i386) excluded from amd64 wine64 rootfs",
        "32-bit libvulkan_kw.so build target absent in pithings/unkernel vk/icd/build.sh",
        "WoW64 syscall/address-space thunking (<4 GiB guest VA constraints) separate from PE64 high-VA contract",
      ],
    },
    steam_proton_isolated_gaps: {
      status: "deferred_until_after_open_game_rendering",
      gaps: [
        "No Steam client, account login, or proprietary runtime assets authorized",
        "steam-runtime / pressure-vessel containerization not required for native PE64 baseline",
        "Proton DXVK 2.x / vkd3d-proton blocked by kwvk 1.2 + missing synchronization2/robustness2/geometryShader/fillModeNonSolid",
      ],
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cfgPath, outPath] = process.argv.slice(2);
  if (!cfgPath || !outPath) {
    process.stderr.write("Usage: generate-report.mjs <config.json> <out.json>\n");
    process.exitCode = 2;
  } else {
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    const report = buildWinePeBaselineReport({
      headlessText: readFileSync(cfg.headlessLog, "utf8"),
      guiText: readFileSync(cfg.guiLog, "utf8"),
      vkDrawText: cfg.vkDrawLog ? readFileSync(cfg.vkDrawLog, "utf8") : null,
      peSha256: cfg.peSha256,
      peMachine: cfg.peMachine,
      peImports: cfg.peImports,
      hostArch: cfg.hostArch,
      wineVersionBanner: cfg.wineVersionBanner,
      virtualTraceLines: cfg.virtualTraceLines ?? 0,
    });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`WINE_PE_REPORT_PASS renderer=${report.native_wine64_pe64_baseline.window.renderer} reservations=${report.native_wine64_pe64_baseline.virtualAllocReservations.length} click_delta=1 exit=0\n`);
  }
}
