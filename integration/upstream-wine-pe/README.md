# Upstream Wine64 + PE64 Scene & Capability Baseline (Z3)

Small MIT-licensed, redistributable **x86-64 (PE32+)** Win32 scene probe (`pe_scene_probe.exe`) and reproducible Wine64 (`WINEARCH=win64`, no-Steam, no-i386, no proprietary DLLs) CI baseline harness.

## Files
- `pe_scene_probe.c` — Pure Win32 C probe compiled with `x86_64-w64-mingw32-gcc`:
  - `--headless-diag`: prints OS/Wine version, PE image base, `VirtualAlloc` high-VA reservation probes (default, `MEM_TOP_DOWN`, `64 GiB`, `512 GiB`, near-ceiling), and runtime `opengl32.dll` / `vulkan-1.dll` capability queries without spoofing.
  - `--gui`: creates a Win32 window, draws a non-fullscreen triangle over a contrasting background (WGL OpenGL with honest GDI fallback if WGL fails), handles `WM_LBUTTONDOWN` / `VK_SPACE` color state transitions, reads back background + foreground pixels, and exits cleanly (`WINE_PE_EXIT status=0`).
- `wine64-debian-manifest.json` — Minimal Debian `bookworm-slim` `amd64` Wine64 package manifest (explicitly excludes `wine32`/`i386`, Steam, Proton, DXVK, `vkd3d-proton`).
- `run-wine-baseline.sh` — CI-only build, PE metadata check, Wine64 `xvfb-run` execution, bounded `WINEDEBUG=+virtual,+loaddll` trace, and report invocation.
- `generate-report.mjs` + `test-generate-report.mjs` — Strict validator producing `wine-pe-baseline-report.json` isolating:
  1. `native_wine64_pe64_baseline`
  2. `graphics_capabilities_and_faults` (verbatim, zero spoofing, `kwvk @ 3aa13b15` cross-reference)
  3. `wow64_isolated_gaps`
  4. `steam_proton_isolated_gaps`

## Non-goals
- No local host builds/tests (GitHub Actions CI only).
- No DXVK, Steam client, logins, or WoW64 claims — native Wine64 window + PE64 draw is the independent first milestone.
- No performance claims on CI software rendering (`perfClaimAllowed: false`).
