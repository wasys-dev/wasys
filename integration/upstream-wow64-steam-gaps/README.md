# WoW64 (`PE32` `i386`) & Steam / Proton Gap Isolation (Z3)

Empirical, zero-login, zero-proprietary-asset CI probe isolating:
- **Layer A**: Standalone 64-bit PE (`PE32+`) under `wine-10.0` (passing in `wasys#43`, `wasys#44`, and Desktop `kwfex#84`).
- **Layer B**: 32-bit PE (`PE32` `i386`) under **Debian `trixie` pure-`amd64` `wine-10.0`**:
  - **Negative control**: `wine64:amd64` without `i386-windows/*.dll` (fails `STATUS_DLL_NOT_FOUND` `c0000135` on `syswow64\ntdll.dll`).
  - **Positive experiment**: downloads `libwine:i386` `.deb` **only** (zero install, zero `libc6:i386`, zero `i386-unix/*.so`), extracts **only** `i386-windows/*.dll`, removes the `i386` foreign arch immediately, asserts `0` installed `:i386` packages, and runs `pe32_wow64_probe.exe` under `strace -f` (`modify_ldt`, `set_thread_area`, `arch_prctl`, `MAP_32BIT`, `clone`/`clone3`, `futex_waitv`, `eventfd2`, `ENOSYS`, signals).
- **Layer C**: Standalone Proton (no Steam client): `DXVK` / `vkd3d-proton` (per `Z3-VK-ICD-DXVK-AUDIT-20261230.md`), `fsync`/`esync`, GStreamer codec plugins.
- **Layer D**: Steam client / `pressure-vessel` (`bwrap`, `CLONE_NEWUSER`, `seccomp`, 32-bit `steam.exe` + CEF/Chromium — deferred).

- **Scope**: `ci_debian_trixie_amd64_only_gap_isolation` (`perfClaimAllowed: false`).
- **Zero** Steam logins, **zero** proprietary assets, **zero** guest Wine/browser runners in this PR.
