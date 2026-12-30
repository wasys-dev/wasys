# ABI 10 Open Game Baseline — `FTEQW` + `LibreQuake` (Z3)

Real, redistributable, open-source 3D FPS game selected against `pithings/unkernel @ 242405bba3ba617b63044c03e6d7d8ce53bf82f1` (`#534`, ABI 10) `.agents/wine.md`, `.agents/vk.md`, and `test/wine/apps/MANIFEST.md` (distinct from Chocolate Doom, zero proprietary assets, zero Steam login):

- **Engine**: `FTEQW` `2025-09-27` (`c781d13`, GPL-2.0-or-later) — supports **4 rendering APIs in one binary** (`gl`, `vk`, `d3d9`, `d3d11`).
  - `x86-64`: `fteqw64.exe` (SHA-256 `7da75f5f6a64ee8f988507bccb0081d58e119947b3132d583273840c19cc3fa9`)
  - `i386` WoW64: `fteqw.exe` (SHA-256 `f661a1960b243bfd736e862fbde5e075b4366232427be2da964762ce4625b77e`)
- **Assets**: `LibreQuake v0.09-beta` `lite` (BSD-3-Clause, SHA-256 `428e736b2f01d953e09a08c60bee975bdc4a0ac2219e97fa095c8af41754da83`, unpacked minus `music/` & `branding/`).
- **Flavour / Arch Split (explicit)**:
  - Native `x86-64`: `wow64`, `amd64`, `proton-x86_64` (x86 front end).
  - `arm64` + FEX: `proton-arm64` (GE-Proton11-20 arm64 + FEX translating x86-64/i386 `fteqw`).
  - `i386` WoW64: `fteqw.exe`.
- **Scope**: `ci_host_wine64_control_only` (`perfClaimAllowed: false`). Zero guest Wine/browser runners in this PR.
