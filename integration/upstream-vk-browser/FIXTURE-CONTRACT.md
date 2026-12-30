# Shared Fixture Contract (`vk_wayland_probe`)

Consumers: **`C3`** (`kwfex` `codex/c3-vk-bundle`), **`Z2`** (`wasys` `codex/z2-vk-browser-probe`), **`Z3`** (Wine64 PE64 scene parity reference).
Target harness: pinned `pithings/unkernel @ 3aa13b15fb25da369d3ce861cd1b6f6ae491624d` `test/vk/x86-game-check.mjs`.

## Binaries & Shaders
- `vk_wayland_probe` — `ELF64` PIE `X86-64`, `DT_NEEDED`: `libc.so.6`, `libvulkan.so.1`, `libwayland-client.so.0`. Zero `arm64`, zero `wafex`/`fex`.
- `probe.vert.spv` — SPIR-V vertex shader (`layout(location = 0) in vec2 inPos;`).
- `probe.frag.spv` — SPIR-V fragment shader (`push_constant vec4 color`).

## Geometry & Visual Contract
- Window: `256×256` `xdg_toplevel` (`title = "kwfex-vk-probe"`).
- Geometry: real **`VK_BUFFER_USAGE_VERTEX_BUFFER_BIT`** (4 `vec2` vertices, NDC `[-0.5, +0.5]`) + **`VK_BUFFER_USAGE_INDEX_BUFFER_BIT`** (6 `uint16_t` indices) drawn with `vkCmdDrawIndexed`.
- Contrasting colors:
  - Clear background: **`RGB(24, 32, 48)`** (dark slate)
  - Foreground quad before click: **`RGB(24, 144, 232)`** (bright blue)
  - Foreground quad after click: **`RGB(232, 144, 24)`** (bright amber)

## Guest Stdout Markers
1. `VK_PROBE_INIT api=<maj>.<min>.<pat> device="<name>" vendor=0x... device_id=0x... type=<t>`
2. `VK_PROBE_SWAPCHAIN ok=1 width=<w> height=<h> images=<n> format=<fmt>`
3. `VK_PROBE_GEOMETRY mode=indexed_vertex vertices=4 indices=6 bg_rgb=24,32,48 before_rgb=24,144,232 after_rgb=232,144,24`
4. `VK_PROBE_SHADERS count=2 vert=<path> frag=<path>`
5. `VK_PROBE_FRAME idx=<n> phase=before bg_rgb=24,32,48 fg_rgb=24,144,232`
6. `VK_PROBE_CLICK state=1 x=<x> y=<y>`
7. `VK_PROBE_FRAME idx=<n> phase=after bg_rgb=24,32,48 fg_rgb=232,144,24`
8. `VK_PROBE_TIMING frames=<n> first_frame_ms=<f> p50_ms=<f> p95_ms=<f>`
9. `VK_PROBE_EXIT status=0 frames=<n> clicked=1 clean=1`

## Acceptance Rules (`vk-browser-driver.mjs` + `vk-browser-oracle.mjs`)
- **Two back-to-back clean runs** (`dualShutdownOk === true`), zero timeouts, zero leaked processes/pages.
- **Wayland `externalImage`**: `externalCommits > 0`, `resolves > 0`, `nulls === 0`, `errors.length === 0`.
- **Non-uniform geometry**: `colours >= 2`, distinct `bgRgb` vs `fgRgb` matching expected colors, AND deterministic `before -> after` transition after `--click`.
- **Shaders (`--capture-shaders` refusal-only per `unkernel @ 3aa13b15`)**: `test/vk/x86-game-check.mjs:27-29` & `x86-game-page.js:17-30` ONLY write `shader-fail-N.{spv,json,wgsl}` when a shader is refused. Therefore an **empty `--capture-shaders` directory (`shaderRefusals === 0`) is the expected PASS case**, and ANY `shader-fail-N` file is a FAIL (`shader_refusals:N`). Real shader execution is verified via guest `VK_PROBE_SHADERS count>=2` (plus optional `stats.renderer.pipelines >= 1`).
- **Optional `--audio-tone` mode (backward compatible; `DT_NEEDED` unchanged)**: uses runtime `dlopen("libasound.so.2")` to play a deterministic 48 kHz stereo `S16_LE` triangle wave (`4800` frames / `9600` non-zero samples, `19200` bytes raw PCM), emitting `VK_PROBE_AUDIO mode=alsa_tone opened=<0|1> frames=<n> non_zero=<nz> err=<e>`. CI verifies both the no-device `-ENOENT` negative path (`opened=0 err=-2`) AND the ALSA `type file` (`slave.pcm "null"`) positive capture proof (`opened=1 frames=4800 non_zero=9600 err=0`, exact byte length & SHA-256 match -> `VK_PROBE_AUDIO_POSITIVE_PASS=1`). Default invocation without `--audio-tone` stays 100% unchanged for `C3`.
- **Non-invasive `sound:` tap (`vk-game-page-audio-tap.mjs`)**: injects `SoundSink` matching `unkernel @ 3aa13b15` `js/core/sound.ts` into `x86-game-page.js` `createKernel(...)` without modifying `unkernel`.
- **C3 live-bundle entrypoint (`run-vk-live-bundle.mjs`)**: chains `--bundle-manifest` SHA-256 verification, optional `--enable-sound-tap` temp overlay (zero mutations to `unkernel`), 2 back-to-back runs via `runDualBrowserCheck`, and `workflow_dispatch` hook (`bundle_run_id` / `bundle_manifest_url`).
- **Renderer labeling**: `swiftshader_functional_only` vs `hardware_gpu`; `perfClaimAllowed: false` on SwiftShader (no perf claims until real hardware A/B).
