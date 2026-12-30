// SPDX-License-Identifier: MIT
// Read-only contract test against official pithings/unkernel @ 242405bba3ba617b63044c03e6d7d8ce53bf82f1 (#534).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { PINNED_DXVK_SHA256 } from "./abi10-dxvk-manifest.mjs";

const unkernelDir = process.env.UNKERNEL_DIR;
if (!unkernelDir) {
  throw new Error("UNKERNEL_DIR must point to read-only unkernel@242405bb checkout");
}

test("pins.sh pins DXVK 1.10.3 and documents explicit wow64 vs proton-arm64 FEX split", () => {
  const pins = readFileSync(join(unkernelDir, "test/wine/pins.sh"), "utf8");
  assert.ok(pins.includes(`dxvk-1 ${PINNED_DXVK_SHA256}`));
  assert.match(pins, /dxvk-1\.10\.3\.tar\.gz/);
  assert.match(pins, /proton-arm64 bc8b7ad6aba1995cd80f232e90b192dba5a56321fa753f6cedcaa60e56da9cb5/);
  assert.match(pins, /wow64 39574efa1132c3ca0d5c77dd2eddbe4a49cca0d6cc2c290ff4924493a1c40314/);
  assert.match(pins, /wine_fix\(\)/);
});

test("vk/icd/icd.c gates geometryShader/tessellationShader strictly to dxvk and exposes VK 1.2", () => {
  const icd = readFileSync(join(unkernelDir, "vk/icd/icd.c"), "utf8");
  assert.match(icd, /f->fillModeNonSolid = 1;/);
  assert.match(icd, /if \(dxvk\)\s*\{[\s\S]*?f->geometryShader = 1;[\s\S]*?f->tessellationShader = 1;/);
  assert.match(icd, /VK_API_VERSION_1_2/);
});

test("browser-check.mjs, browser-page.js, and page-check.mjs match ABI 10 oracle interface", () => {
  const bc = readFileSync(join(unkernelDir, "test/wine/browser-check.mjs"), "utf8");
  const bp = readFileSync(join(unkernelDir, "test/wine/browser-page.js"), "utf8");
  const pc = readFileSync(join(unkernelDir, "test/wine/page-check.mjs"), "utf8");
  assert.match(bc, /d3d9@dxvk-1/);
  assert.match(bc, /--capture-shaders/);
  assert.match(bp, /globalThis\.KWVK_CAPTURE\s*=/);
  assert.match(bp, /const name = `shader-fail-\$\{seen\.size\}`/);
  assert.match(pc, /d3d9dxvk:\s*\["x64\/cube9",\s*"DXVK=1 "\]/);
  assert.match(pc, /d3d11dxvk:\s*\["x64\/cube11",\s*"DXVK=1 "\]/);
  assert.match(pc, /near\(x\.corner,\s*\[32,\s*48,\s*80\]/);
  assert.match(pc, /moved > 1000/);
});

test(".agents/wine.md explicitly splits x86_64 front end vs arm64 GE-Proton+FEX", () => {
  const md = readFileSync(join(unkernelDir, ".agents/wine.md"), "utf8");
  assert.match(md, /\| `wow64` \| 11\.0 x86-64, new WoW64 \| x86-64, i386 PE \| x86 front end/);
  assert.match(md, /\| `proton-arm64` \| GE-Proton11-20 arm64 with FEX \| arm64, x86-64, i386 PE \| A64/);
  assert.match(md, /DXVK 2 and 3, vkd3d-proton: Vulkan 1\.3 and more/);
});
