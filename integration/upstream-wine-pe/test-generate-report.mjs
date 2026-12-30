// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { buildWinePeBaselineReport } from "./generate-report.mjs";

const HEADLESS = [
  "WINE_PE_INIT machine=x86_64 image_base=0x140000000 os=10.0.19043 wine_version=9.0 ptr_bits=64",
  "WINE_PE_VA_LIMITS min_app=0x10000 max_app=0x7fffffff0000 page_size=4096 alloc_gran=65536",
  "WINE_PE_RESERVE label=default_64m hint=0x0 base=0x1000000 size=67108864 ok=1 err=0",
  "WINE_PE_RESERVE label=top_down_64m hint=0x0 base=0x7ffff0000000 size=67108864 ok=1 err=0",
  "WINE_PE_RESERVE label=high_64g_64m hint=0x1000000000 base=0x1000000000 size=67108864 ok=1 err=0",
  "WINE_PE_RESERVE label=high_512g_64m hint=0x8000000000 base=0x8000000000 size=67108864 ok=1 err=0",
  "WINE_PE_CAPS opengl=1 vulkan_loader=0 vk_devices=0 api_version=0.0.0 device_name=none dyn_render=-1 sync2=-1 geom=-1 fill_non_solid=-1 logic_op=-1 vpipe_stores=-1 shader_int64=-1",
  "WINE_PE_EXIT status=0 mode=headless-diag",
].join("\n");

const GUI = [
  HEADLESS.replace("WINE_PE_EXIT status=0 mode=headless-diag", "WINE_PE_VK_SMOKE inst_ver=1.4.318 dev_ok=1 buf_ok=1 wait_ok=1 err=0"),
  "WINE_PE_AUDIO winmm=1 devs=0 opened=0 written_frames=0 err=0",
  "WINE_PE_GL ok=1 renderer=llvmpipe version=4.5",
  "WINE_PE_DRAW phase=before renderer=opengl bg_rgb=24,96,224 fg_rgb=240,240,240 tri_diff=1",
  "WINE_PE_INPUT kind=lbutton x=160 y=120 state=1",
  "WINE_PE_DRAW phase=after renderer=opengl bg_rgb=224,140,24 fg_rgb=24,48,160 tri_diff=1 click_delta=1",
  "WINE_PE_EXIT status=0 mode=gui",
].join("\n");

const VK_DRAW = [
  "WINE_PE_VK_DRAW phase=before bg_rgb=24,32,48 fg_rgb=24,144,232 tri_diff=1 vertices=4 indices=6",
  "WINE_PE_VK_DRAW phase=after bg_rgb=24,32,48 fg_rgb=232,144,24 tri_diff=1 click_delta=1 vertices=4 indices=6",
  "WINE_PE_VK_DRAW ok=1 readback_bytes=307200 err=0",
  "WINE_PE_EXIT status=0 mode=vulkan",
].join("\n");

const BASE_ARGS = {
  headlessText: HEADLESS,
  guiText: GUI,
  vkDrawText: VK_DRAW,
  peSha256: "a".repeat(64),
  peMachine: "IMAGE_FILE_MACHINE_AMD64",
  peImports: ["KERNEL32.dll", "USER32.dll", "GDI32.dll", "OPENGL32.dll"],
  hostArch: "x86_64",
  wineVersionBanner: "wine-9.0",
  virtualTraceLines: 42,
};

test("buildWinePeBaselineReport accepts clean Wine64 PE64 baseline and isolates gaps", () => {
  const report = buildWinePeBaselineReport(BASE_ARGS);
  assert.equal(report.native_wine64_pe64_baseline.passed, true);
  assert.equal(report.perfClaimAllowed, false);
  assert.equal(report.graphics_capabilities_and_faults.spoofed, false);
  assert.equal(report.native_wine64_pe64_baseline.virtualAllocReservations.length, 4);
  assert.equal(report.native_wine64_pe64_baseline.audio.winmm, true);
  assert.equal(report.native_wine64_pe64_baseline.vulkanSmoke.deviceOk, true);
  assert.equal(report.native_wine64_pe64_baseline.vulkanIndexedDraw.ok, true);
  assert.equal(report.native_wine64_pe64_baseline.vulkanIndexedDraw.indices, 6);
  assert.equal(report.wow64_isolated_gaps.status, "deferred_isolated_from_pe64");
  assert.equal(report.steam_proton_isolated_gaps.status, "deferred_until_after_open_game_rendering");
});

test("rejects missing click delta, blank geometry, spoofed sync2, and non-zero exit", () => {
  assert.throws(
    () => buildWinePeBaselineReport({ ...BASE_ARGS, guiText: GUI.replace("click_delta=1", "click_delta=0") }),
    /click must produce/,
  );
  assert.throws(
    () => buildWinePeBaselineReport({ ...BASE_ARGS, guiText: GUI.replace("phase=before renderer=opengl bg_rgb=24,96,224 fg_rgb=240,240,240 tri_diff=1", "phase=before renderer=opengl bg_rgb=24,96,224 fg_rgb=24,96,224 tri_diff=0") }),
    /distinct background vs triangle/,
  );
  assert.throws(
    () => buildWinePeBaselineReport({ ...BASE_ARGS, guiText: GUI.replace("sync2=-1", "sync2=1") }),
    /must not spoof sync2/,
  );
  assert.throws(
    () => buildWinePeBaselineReport({ ...BASE_ARGS, guiText: GUI.replace("WINE_PE_EXIT status=0 mode=gui", "WINE_PE_EXIT status=21 mode=gui") }),
    /exited 21/,
  );
  assert.throws(
    () => buildWinePeBaselineReport({ ...BASE_ARGS, peMachine: "IMAGE_FILE_MACHINE_I386" }),
    /PE32\+ x86-64/,
  );
});
