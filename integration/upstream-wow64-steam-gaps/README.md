# WoW64 (`PE32` `i386`) & Steam / Proton Gap Isolation (Z3)

Empirical, zero-login, zero-proprietary-asset CI probe isolating:
- **Negative controls** (`default_wine64`, `win64_explicit`): pure `amd64` `wine-10.0` without `i386-windows/*.dll` (fails `STATUS_DLL_NOT_FOUND` `c0000135` on `syswow64\ntdll.dll`).
- **Full pure-`amd64` new-WoW64** (`win64_pure_amd64_pe32_dlls` console + `win64_gui_full` `--gui`): downloads `libwine:i386` `.deb` **only** (zero install, zero `libc6:i386`, zero `i386-unix/*.so`), extracts **only** `i386-windows/*.dll`, tests Win32 320×240 GDI DIB triangle contrast + `WM_LBUTTONDOWN` click delta + safe bounded `WHDR_DONE && !WHDR_INQUEUE` `winmm.dll` audio under zero-X11 `winewayland.drv` + `ALSA type file` + `strace -f`.
- **Pruned minimal `i386-windows/`** (`win64_gui_pruned`): builds the exact kernel `openat`-observed allowlist across `wineboot --init`, console probe, and `--gui` probe, replaces `i386-windows/` with ONLY that pruned subset on a fresh prefix, and re-verifies `--gui` + safe `winmm` audio + `modify_ldt == 0`!
- **Scope**: `ci_debian_trixie_amd64_only_gap_isolation` (`perfClaimAllowed: false`). Zero Steam logins, zero proprietary assets, zero guest Wine/browser runners.
