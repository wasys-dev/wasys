// SPDX-License-Identifier: MIT
// ABI 10 bundle manifest contract & SHA-256 verifier for C3 (codex/c3-abi10-vk-bundle)
// targeting official pithings/unkernel @ 242405bba3ba617b63044c03e6d7d8ce53bf82f1 (#534).
//
// Strictly enforces:
//   - abi === 10 (NEVER mixes ABI 9 / 3aa13b15 components!)
//   - Explicit guestArch split: "x86_64" vs "arm64_fex_ge_proton" (NEVER conflated!)
//   - DXVK 1.10.3 pin (rejects DXVK 2.x / 3.x which require Vulkan 1.3 per gap 7)
//   - SHA-256 verification of every required asset on disk.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const PINNED_UNKERNEL_ABI = 10;
export const PINNED_UNKERNEL_SHA = "242405bba3ba617b63044c03e6d7d8ce53bf82f1";
export const ABI9_FORBIDDEN_SHAS = new Set([
  "3aa13b15fb25da369d3ce861cd1b6f6ae491624d",
]);

export const PINNED_DXVK_VERSION = "1.10.3";
export const PINNED_DXVK_SHA256 =
  "8d1a3c912761b450c879f98478ae64f6f6639e40ce6848170a0f6b8596fd53c6";

export const VALID_GUEST_ARCHES = new Set(["x86_64", "arm64_fex_ge_proton"]);

export const FLAVOUR_ARCH_MAP = {
  wow64: "x86_64",
  amd64: "x86_64",
  i386: "x86_64",
  "proton-x86_64": "x86_64",
  "proton-arm64": "arm64_fex_ge_proton",
};

export const CPU_PATH_MAP = {
  x86_64: "kwemu_x86",
  arm64_fex_ge_proton: "arm64_fex_ge_proton",
};

// Desktop ABI 10 CPU artifact reference (#7018, kwfex#86).
export const DESKTOP_ABI10_CPU_REF = {
  pr: "wasys-dev/kwfex#86",
  sha: "7ea1185f44b91742163440ef03e5a167420c6adb",
  runId: 52771126678,
  artifactPrefix: "upstream-up-abi10-",
  rootFiles: ["kernel32.wasm", "kernel64.wasm", "build.txt", "kernel.txt", "kw_emu.h"],
  profile: "up",
  abi: 10,
};

export const REQUIRED_ASSETS = [
  "kernel",
  "naga",
  "debianErofs",
  "wineData",
  "wineOpt",
  "icd",
];

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Validates the structural, ABI, architecture, and DXVK-version invariants of
 * an abi10-bundle-manifest.json object WITHOUT touching the filesystem.
 */
export function validateAbi10ManifestObject(raw) {
  const errors = [];
  if (!raw || typeof raw !== "object") {
    return { ok: false, errors: ["manifest_not_object"] };
  }

  // 1. Strict ABI 10 isolation (reject ABI 9 / mixed pins).
  if (raw.abi !== PINNED_UNKERNEL_ABI) {
    errors.push(`abi_mismatch:got=${raw.abi}:want=${PINNED_UNKERNEL_ABI}`);
  }
  const pin = String(raw.unkernelPin ?? "").toLowerCase();
  if (ABI9_FORBIDDEN_SHAS.has(pin) || pin.startsWith("3aa13b15")) {
    errors.push(`forbidden_abi9_unkernel_pin:${pin}`);
  } else if (pin !== PINNED_UNKERNEL_SHA) {
    errors.push(`unkernel_pin_mismatch:got=${pin}:want=${PINNED_UNKERNEL_SHA}`);
  }

  // 2. Explicit architecture split: x86_64 vs arm64_fex_ge_proton.
  const guestArch = raw.guestArch;
  if (!VALID_GUEST_ARCHES.has(guestArch)) {
    errors.push(`invalid_guest_arch:${guestArch}`);
  }
  const flavour = raw.flavour;
  if (flavour === "debian-arm64") {
    errors.push("flavour_debian_arm64_cannot_load_dxvk");
  } else if (!Object.hasOwn(FLAVOUR_ARCH_MAP, flavour)) {
    errors.push(`invalid_wine_flavour:${flavour}`);
  } else if (VALID_GUEST_ARCHES.has(guestArch) && FLAVOUR_ARCH_MAP[flavour] !== guestArch) {
    errors.push(`arch_flavour_mismatch:flavour=${flavour}:guestArch=${guestArch}:want=${FLAVOUR_ARCH_MAP[flavour]}`);
  }

  // 3. DXVK 1.10.3 pin (reject 2.x/3.x requiring Vulkan 1.3 per gap 7).
  if (raw.dxvkVersion !== PINNED_DXVK_VERSION) {
    errors.push(`unsupported_dxvk_version:got=${raw.dxvkVersion}:want=${PINNED_DXVK_VERSION}`);
  }
  if (raw.dxvkSha256 !== undefined && String(raw.dxvkSha256).toLowerCase() !== PINNED_DXVK_SHA256) {
    errors.push(`dxvk_sha256_mismatch:got=${raw.dxvkSha256}`);
  }

  // 4. Required asset entries + per-asset ABI mix rejection.
  const assets = raw.assets;
  if (!assets || typeof assets !== "object") {
    errors.push("missing_assets_object");
  } else {
    for (const key of REQUIRED_ASSETS) {
      const entry = assets[key];
      if (!entry || typeof entry.path !== "string" || typeof entry.sha256 !== "string") {
        errors.push(`missing_asset_entry:${key}`);
        continue;
      }
      if (!/^[0-9a-f]{64}$/i.test(entry.sha256)) {
        errors.push(`invalid_asset_sha256:${key}`);
      }
      if (entry.abi !== undefined && entry.abi !== PINNED_UNKERNEL_ABI) {
        errors.push(`asset_abi_mix:${key}:got=${entry.abi}:want=${PINNED_UNKERNEL_ABI}`);
      }
      if (entry.unkernelPin !== undefined && ABI9_FORBIDDEN_SHAS.has(String(entry.unkernelPin).toLowerCase())) {
        errors.push(`asset_forbidden_abi9_pin:${key}`);
      }
      if (entry.arch !== undefined && VALID_GUEST_ARCHES.has(guestArch)) {
        const expectedIcdArch = guestArch === "arm64_fex_ge_proton" ? "arm64" : "x86_64";
        if (key === "icd" && entry.arch !== expectedIcdArch) {
          errors.push(`icd_arch_mismatch:guestArch=${guestArch}:icdArch=${entry.arch}:want=${expectedIcdArch}`);
        }
      }
    }
  }

  // 5. Optional Desktop ABI 10 CPU artifact provenance (kwfex#86 upstream-up-abi10-*).
  if (raw.cpuArtifact !== undefined) {
    const ca = raw.cpuArtifact;
    if (!ca || typeof ca !== "object") {
      errors.push("invalid_cpu_artifact");
    } else {
      if (ca.abi !== PINNED_UNKERNEL_ABI) {
        errors.push(`cpu_artifact_abi_mismatch:got=${ca.abi}:want=${PINNED_UNKERNEL_ABI}`);
      }
      if (ca.profile !== "up") {
        errors.push(`cpu_artifact_profile_mismatch:got=${ca.profile}:want=up`);
      }
      if (String(ca.unkernelPin ?? "").toLowerCase() !== PINNED_UNKERNEL_SHA) {
        errors.push(`cpu_artifact_pin_mismatch:got=${ca.unkernelPin}`);
      }
      for (const w of ["kernel32Sha256", "kernel64Sha256"]) {
        if (typeof ca[w] !== "string" || !/^[0-9a-f]{64}$/i.test(ca[w])) {
          errors.push(`cpu_artifact_missing_${w}`);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Loads abi10-bundle-manifest.json from disk, validates all ABI 10 / arch / DXVK
 * invariants, and SHA-256 verifies every required asset file.
 */
export function loadAndVerifyAbi10Manifest(manifestPath, baseDir = null) {
  const absManifest = resolve(manifestPath);
  if (!existsSync(absManifest)) {
    throw new Error(`abi10 manifest not found: ${absManifest}`);
  }
  const raw = JSON.parse(readFileSync(absManifest, "utf8"));
  const validation = validateAbi10ManifestObject(raw);
  if (!validation.ok) {
    throw new Error(`abi10 manifest invalid: ${validation.errors.join(", ")}`);
  }

  const root = baseDir ? resolve(baseDir) : resolve(absManifest, "..");
  const resolvedAssets = {};
  const verifiedHashes = {};

  for (const key of REQUIRED_ASSETS) {
    const entry = raw.assets[key];
    const filePath = resolve(root, entry.path);
    if (!existsSync(filePath)) {
      throw new Error(`abi10 asset "${key}" missing on disk: ${filePath}`);
    }
    const actual = sha256File(filePath);
    const expected = entry.sha256.toLowerCase();
    if (actual !== expected) {
      throw new Error(`abi10 asset "${key}" sha256 mismatch: got=${actual} want=${expected}`);
    }
    resolvedAssets[key] = filePath;
    verifiedHashes[key] = actual;
  }

  return {
    manifestPath: absManifest,
    abi: raw.abi,
    unkernelPin: raw.unkernelPin,
    guestArch: raw.guestArch,
    cpuPath: CPU_PATH_MAP[raw.guestArch] ?? "unknown",
    flavour: raw.flavour,
    dxvkVersion: raw.dxvkVersion,
    assets: resolvedAssets,
    verifiedHashes,
  };
}
