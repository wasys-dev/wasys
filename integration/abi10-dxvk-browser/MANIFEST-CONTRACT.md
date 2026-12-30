# ABI 10 `abi10-bundle-manifest.json` Contract (`C3` <-> `Z2`)

Target upstream: **`pithings/unkernel @ 242405bba3ba617b63044c03e6d7d8ce53bf82f1`** (`#534`, **ABI 10**).
**Strict isolation**: NEVER mix ABI 9 (`3aa13b15`) components with ABI 10 (`242405bb`).

## Required JSON Schema
```json
{
  "abi": 10,
  "unkernelPin": "242405bba3ba617b63044c03e6d7d8ce53bf82f1",
  "guestArch": "x86_64",
  "flavour": "wow64",
  "dxvkVersion": "1.10.3",
  "dxvkSha256": "8d1a3c912761b450c879f98478ae64f6f6639e40ce6848170a0f6b8596fd53c6",
  "cpuArtifact": {
    "pr": "wasys-dev/kwfex#86",
    "sha": "7ea1185f44b91742163440ef03e5a167420c6adb",
    "runId": 52771126678,
    "artifactPrefix": "upstream-up-abi10-",
    "profile": "up",
    "abi": 10,
    "unkernelPin": "242405bba3ba617b63044c03e6d7d8ce53bf82f1",
    "kernel32Sha256": "<64-hex>",
    "kernel64Sha256": "<64-hex>"
  },
  "assets": {
    "kernel":      { "path": "unkernel.wasm",   "sha256": "<64-hex>", "abi": 10 },
    "naga":        { "path": "kwvk-naga.wasm",  "sha256": "<64-hex>", "abi": 10 },
    "debianErofs": { "path": "debian.erofs",    "sha256": "<64-hex>", "abi": 10 },
    "wineData":    { "path": "wine-data.img",   "sha256": "<64-hex>", "abi": 10 },
    "wineOpt":     { "path": "wine-opt.ext4",   "sha256": "<64-hex>", "abi": 10 },
    "icd":         { "path": "libvulkan_kw.so", "sha256": "<64-hex>", "abi": 10, "arch": "x86_64" }
  }
}
```

## Architecture Split (NEVER conflate!)
| `guestArch` | Allowed `flavour` values | Required `icd.arch` | CPU Execution Path |
| --- | --- | --- | --- |
| `"x86_64"` | `wow64`, `amd64`, `i386`, `proton-x86_64` | `"x86_64"` | x86 front end |
| `"arm64_fex_ge_proton"` | `proton-arm64` | `"arm64"` | A64 + FEX translation DLLs (`wine_fix()` applied!) |

- `debian-arm64` is **REJECTED** for DXVK (`no Direct3DCreate9`, x86 DLLs only).
- **DXVK version**: MUST be `"1.10.3"` (`dxvk-1`). DXVK `2.7.1` / `3.2.1` / `vkd3d-proton 3.2` are unsupported (`gap 7`, Vulkan 1.3 required).

## D3D9 -> D3D11 Oracle Rules (`abi10-dxvk-oracle.mjs`)
1. `d3d9dxvk` MUST run and pass **before** `d3d11dxvk`.
2. Pixel check matches `test/wine/page-check.mjs:328-334`: corner RGB near `[32, 48, 80]`, `colours >= 16`, `offBgPixels > width*height*0.05`, `changedPixels > 1000`.
3. Refusal-only `--capture-shaders` (`browser-page.js:17-27`): empty dir (`shaderRefusals === 0`) = PASS; any `shader-fail-N.{spv,json,wgsl}` = FAIL.
4. `vk.stats.renderer.errors === 0`, `vk.stats.renderer.lost === 0`, `draws > 0` (when reported), and **zero** `refused pipeline` / `unsupported shader` / `missing draw` lines in host/guest logs (**`FL11_0` reporting or exit `0` alone NEVER certifies the renderer!**).
5. **Two back-to-back clean closes** (`dualShutdownOk === true`), zero leaked processes/pages.
6. Explicit `rendererClass`: `"swiftshader_functional_only"` (`perfClaimAllowed: false`) vs `"hardware_gpu"`, plus explicit `cpuPath`: `"kwemu_x86"` vs `"arm64_fex_ge_proton"`.
7. Desktop ABI 10 CPU artifact (`kwfex#86 @ 7ea1185f44b91742163440ef03e5a167420c6adb`, run `52771126678`, `upstream-up-abi10-<sha>`): `kernel32.wasm`, `kernel64.wasm`, `build.txt`, `kernel.txt`, `kw_emu.h`, `boot-*` logs (`profile=up`, `abi=10`, both UP widths). Upstream `browser-check.mjs` also needs matched `debian.erofs` + `wine-opt.ext4` for Wine 11/Proton + `dxvk-1`.
