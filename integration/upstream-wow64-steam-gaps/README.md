# WoW64 (`PE32` `i386`) & Steam / Proton Gap Isolation (Z3)

Empirical, zero-login, zero-proprietary-asset CI probe isolating the gap between:
- **Layer A**: Standalone 64-bit PE (`PE32+`) under `wine-10.0` (already passing in `wasys#43` & `wasys#44`).
- **Layer B**: 32-bit PE (`PE32` `i386`) under **Debian `trixie` `amd64`-only `wine-10.0`** (explicitly **no** `dpkg --add-architecture i386`, **no** `wine32:i386`), capturing `strace` syscalls (`modify_ldt`, `set_thread_area`, `arch_prctl`, `MAP_32BIT`, `futex_waitv`, `eventfd2`, `unshare`, `seccomp`) and comparing against read-only `pithings/unkernel @ 3aa13b15`.
- **Layer C**: Standalone Proton (no Steam client): `DXVK` / `vkd3d-proton` (per `Z3-VK-ICD-DXVK-AUDIT-20261230.md`), `fsync`/`esync`, `winegstreamer` / media codecs.
- **Layer D**: Steam client / `pressure-vessel` (`bwrap`, `CLONE_NEWUSER`, `seccomp`, 32-bit `steam.exe` + CEF/Chromium — explicitly deferred).

- **Scope**: `ci_debian_trixie_amd64_only_gap_isolation` (`perfClaimAllowed: false`).
- **Zero** Steam logins, **zero** proprietary assets, **zero** guest Wine/browser runners in this PR.
