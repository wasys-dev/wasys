#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Empirical WoW64 (PE32 i386) + Steam/Proton layer gap probe inside debian:trixie-slim (amd64).
# Runs BOTH:
#   1) Negative controls (pure amd64-only, NO i386-windows/*.dll): default_wine64, win64_explicit
#   2) Positive test (pure amd64 + EXTRACTED PE32 i386-windows/*.dll ONLY; ZERO libc6:i386,
#      ZERO i386-unix/*.so, ZERO installed :i386 dpkg packages!): win64_pure_amd64_pe32_dlls
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
pe32_exe=${1:?path to pe32_wow64_probe.exe}
out_dir=${2:?output dir}
mkdir -p "$out_dir"
trap 'chmod -R a+rX "$out_dir" || true' EXIT

apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  wine64 libasound2t64 libwayland-client0 libgl1 libgl1-mesa-dri strace python3 ca-certificates file dpkg-dev > /dev/null

ARCH=$(dpkg --print-architecture)
FOREIGN=$(dpkg --print-foreign-architectures | tr '\n' ' ' | sed 's/ *$//')
echo "HOST_DPKG_ARCH=$ARCH FOREIGN_ARCHS=[$FOREIGN]"
[ "$ARCH" = "amd64" ] || { echo "ERROR: expected amd64 container, got $ARCH" >&2; exit 1; }
[ -z "$FOREIGN" ] || { echo "ERROR: expected zero foreign archs initially, got $FOREIGN" >&2; exit 1; }

WINE_BIN=$(command -v wine64 || command -v wine || { [ -x /usr/lib/wine/wine64 ] && echo /usr/lib/wine/wine64; } || true)
WINESERVER=$(command -v wineserver || { [ -x /usr/lib/wine/wineserver64 ] && echo /usr/lib/wine/wineserver64; } || true)
[ -n "$WINE_BIN" ] || { echo "ERROR: wine64 not found" >&2; exit 1; }
WINE_VER=$("$WINE_BIN" --version)
echo "WOW64_CI_WINE_VER=$WINE_VER"

WINE_ROOT="/usr/lib/x86_64-linux-gnu/wine"
{
  echo "WINE_BIN=$WINE_BIN"
  echo "WINE_VER=$WINE_VER"
  echo "DPKG_ARCH=$ARCH"
  echo "FOREIGN_ARCHS=$FOREIGN"
  for sub in x86_64-windows x86_64-unix i386-windows i386-unix; do
    if [ -d "$WINE_ROOT/$sub" ]; then
      cnt=$(find "$WINE_ROOT/$sub" -maxdepth 1 -type f | wc -l)
      echo "DIR $sub exists=1 files=$cnt"
    else
      echo "DIR $sub exists=0 files=0"
    fi
  done
  echo "--- ORIGINAL i386-windows contents ---"
  ls -la "$WINE_ROOT/i386-windows" 2>/dev/null || true
  for dll in \
    x86_64-windows/wow64.dll \
    x86_64-windows/wow64cpu.dll \
    x86_64-windows/wow64win.dll \
    x86_64-windows/ntdll.dll \
    x86_64-windows/kernel32.dll \
    i386-windows/ntdll.dll \
    i386-windows/kernel32.dll \
    i386-windows/winmm.dll \
    i386-windows/opengl32.dll \
    i386-windows/winevulkan.dll \
    x86_64-unix/winegstreamer.so \
    x86_64-unix/winevulkan.so \
    x86_64-windows/winegstreamer.dll; do
    if [ -e "$WINE_ROOT/$dll" ]; then
      echo "FILE $dll present=1"
    else
      echo "FILE $dll present=0"
    fi
  done
  echo "--- DPKG wine64 metadata ---"
  dpkg-query -W -f='Package=${Package}\nVersion=${Version}\nDepends=${Depends}\nRecommends=${Recommends}\nSuggests=${Suggests}\n' wine64 2>/dev/null || true
  echo "--- SYSCTL userns ---"
  cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo "unprivileged_userns_clone=unavailable"
} > "$out_dir/wine64-layout.txt"
cat "$out_dir/wine64-layout.txt"

TRACE_LIST="modify_ldt,set_thread_area,get_thread_area,arch_prctl,mmap,clone,clone3,personality,seccomp,unshare,eventfd2"
if strace -e trace=futex_waitv true >/dev/null 2>&1; then
  TRACE_LIST="${TRACE_LIST},futex_waitv"
fi
echo "STRACE_FILTER=$TRACE_LIST"

run_probe() {
  local mode=$1
  local prefix="/tmp/wow64-pfx-${mode}"
  local out_log="$out_dir/probe-${mode}.log"
  local dbg_log="$out_dir/probe-${mode}-debug.log"
  local strace_log="$out_dir/probe-${mode}-strace.log"
  local sys_hits="$out_dir/probe-${mode}-syscalls.log"
  rm -rf "$prefix"
  mkdir -p "$prefix"

  echo "=== RUN MODE: $mode ==="
  set +e
  if [ "$mode" = "default_wine64" ]; then
    WINEPREFIX="$prefix" WINEDLLOVERRIDES="mscoree,mshtml=" WINEDEBUG=+wow,+loaddll,+virtual,+seh \
      strace -f -qq -e "trace=${TRACE_LIST}" -o "$strace_log" \
      "$WINE_BIN" "$pe32_exe" > "$out_log" 2> "$dbg_log"
    rc=$?
  else
    WINEARCH=win64 WINEPREFIX="$prefix" WINEDLLOVERRIDES="mscoree,mshtml=" WINEDEBUG=-all \
      "$WINE_BIN" wineboot --init > /dev/null 2>&1
    if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi
    if [ -f "$prefix/drive_c/windows/syswow64/ntdll.dll" ]; then
      echo "SYSWOW64_NTDLL_PRESENT=1"
    else
      echo "SYSWOW64_NTDLL_PRESENT=0"
    fi
    WINEARCH=win64 WINEPREFIX="$prefix" WINEDLLOVERRIDES="mscoree,mshtml=" WINEDEBUG=+wow,+loaddll,+virtual,+seh \
      strace -f -qq -e "trace=${TRACE_LIST}" -o "$strace_log" \
      "$WINE_BIN" "$pe32_exe" > "$out_log" 2> "$dbg_log"
    rc=$?
  fi
  set -e
  if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi
  echo "$rc" > "$out_dir/rc-${mode}.txt"
  echo "MODE_${mode}_RC=$rc"
  echo "--- stdout ---"
  cat "$out_log" || true
  grep -i -E 'wow|i386|wine32|err:|could not load|failed|seh|syswow64' "$dbg_log" 2>/dev/null | head -n 50 > "$out_dir/probe-${mode}-diag.log" || true
  echo "--- stderr head ---"
  cat "$out_dir/probe-${mode}-diag.log" || true
  grep -E 'modify_ldt|set_thread_area|get_thread_area|MAP_32BIT|ENOSYS|futex_waitv|eventfd2|seccomp|unshare|--- SIG(SEGV|ILL|BUS|ABRT)' "$strace_log" 2>/dev/null | head -n 80 > "$sys_hits" || true
  echo "--- interesting syscalls/signals (top 30) ---"
  head -n 30 "$sys_hits" || true
  rm -rf "$prefix"
}

# Negative controls: pure amd64-only without i386-windows/*.dll.
run_probe "default_wine64"
run_probe "win64_explicit"

# Wave 21 positive experiment: download libwine:i386 .deb ONLY (ZERO install, ZERO libc6:i386,
# ZERO i386-unix/*.so), extract ONLY i386-windows/*.dll, copy into wine64's i386-windows/,
# remove i386 foreign arch immediately, and verify 0 installed :i386 packages!
echo "=== EXTRACTING PE32 i386-windows/*.dll ONLY (NO i386 INSTALL) ==="
mkdir -p /tmp/wow64-dl /tmp/wow64-ext
dpkg --add-architecture i386
apt-get update -qq
(cd /tmp/wow64-dl && apt-get download libwine:i386)
dpkg --remove-architecture i386
apt-get update -qq || true
rm -rf /var/lib/apt/lists/*

DEB_FILE=$(ls -1 /tmp/wow64-dl/libwine_*.deb | head -n 1)
DEB_BYTES=$(stat -c %s "$DEB_FILE")
dpkg-deb -x "$DEB_FILE" /tmp/wow64-ext
SRC_I386_WIN=$(find /tmp/wow64-ext -type d -name 'i386-windows' | head -n 1)
[ -n "$SRC_I386_WIN" ] || { echo "ERROR: i386-windows not found in $DEB_FILE" >&2; exit 1; }
SRC_I386_UNIX=$(find /tmp/wow64-ext -type d -name 'i386-unix' | head -n 1 || true)
UNIX_BYTES=0
UNIX_FILES=0
if [ -n "$SRC_I386_UNIX" ]; then
  UNIX_BYTES=$(du -sb "$SRC_I386_UNIX" | awk '{print $1}')
  UNIX_FILES=$(find "$SRC_I386_UNIX" -maxdepth 1 -type f | wc -l)
fi

mkdir -p "$WINE_ROOT/i386-windows"
cp -a "$SRC_I386_WIN"/. "$WINE_ROOT/i386-windows"/

EXTRACTED_FILES=$(find "$WINE_ROOT/i386-windows" -maxdepth 1 -type f | wc -l)
EXTRACTED_BYTES=$(du -sb "$WINE_ROOT/i386-windows" | awk '{print $1}')
EXTRACTED_MIB=$(python3 -c "print(round($EXTRACTED_BYTES / (1024 * 1024), 2))")
I386_INSTALLED=$(dpkg-query -W -f='${Package}:${Architecture} ${Status}\n' 2>/dev/null | grep ':i386 ' | grep -c 'install ok installed' || true)
I386_UNIX_PRESENT=0
[ -d "$WINE_ROOT/i386-unix" ] && I386_UNIX_PRESENT=1
FOREIGN_AFTER=$(dpkg --print-foreign-architectures | tr '\n' ' ' | sed 's/ *$//')

{
  echo "DEB_FILE=$(basename "$DEB_FILE")"
  echo "DEB_BYTES=$DEB_BYTES"
  echo "SRC_I386_WIN=${SRC_I386_WIN#/tmp/wow64-ext}"
  echo "I386_WINDOWS_FILES=$EXTRACTED_FILES"
  echo "I386_WINDOWS_BYTES=$EXTRACTED_BYTES"
  echo "I386_WINDOWS_MIB=$EXTRACTED_MIB"
  echo "SKIPPED_I386_UNIX_FILES=$UNIX_FILES"
  echo "SKIPPED_I386_UNIX_BYTES=$UNIX_BYTES"
  echo "I386_UNIX_PRESENT_IN_WINE64=$I386_UNIX_PRESENT"
  echo "INSTALLED_I386_PACKAGES=$I386_INSTALLED"
  echo "FOREIGN_ARCHS_AFTER=$FOREIGN_AFTER"
  for dll in ntdll.dll kernel32.dll user32.dll gdi32.dll winmm.dll opengl32.dll winevulkan.dll; do
    if [ -e "$WINE_ROOT/i386-windows/$dll" ]; then
      echo "COPIED i386-windows/$dll present=1"
    else
      echo "COPIED i386-windows/$dll present=0"
    fi
  done
} > "$out_dir/i386-windows-extract.txt"
cat "$out_dir/i386-windows-extract.txt"
[ "$I386_INSTALLED" = "0" ] || { echo "ERROR: unexpected :i386 packages installed: $I386_INSTALLED" >&2; exit 1; }
[ "$I386_UNIX_PRESENT" = "0" ] || { echo "ERROR: i386-unix must NOT exist in pure-amd64 test" >&2; exit 1; }
rm -rf /tmp/wow64-dl /tmp/wow64-ext

# Positive test: pure amd64 wine64 + ONLY i386-windows/*.dll!
run_probe "win64_pure_amd64_pe32_dlls"

python3 - "$out_dir" "$WINE_VER" "$ARCH" "$TRACE_LIST" <<'PY'
import json, os, re, sys

out_dir, wine_ver, arch, trace_list = sys.argv[1:5]

layout = {"dirs": {}, "files": {}, "dpkg": {}}
for line in open(os.path.join(out_dir, "wine64-layout.txt"), encoding="utf-8", errors="replace"):
    line = line.strip()
    if line.startswith("DIR "):
        parts = dict(tok.split("=", 1) for tok in line.split()[2:])
        layout["dirs"][line.split()[1]] = {"exists": parts["exists"] == "1", "files": int(parts["files"])}
    elif line.startswith("FILE "):
        name = line.split()[1]
        present = line.split("present=", 1)[1] == "1"
        layout["files"][name] = present
    elif line.startswith(("Package=", "Version=", "Depends=", "Recommends=", "Suggests=")):
        k, v = line.split("=", 1)
        layout["dpkg"][k.lower()] = v
    elif line.startswith("unprivileged_userns_clone") or line in ("0", "1"):
        layout["unprivileged_userns_clone"] = line

extract = {}
for line in open(os.path.join(out_dir, "i386-windows-extract.txt"), encoding="utf-8", errors="replace"):
    line = line.strip()
    if "=" in line and not line.startswith("COPIED "):
        k, v = line.split("=", 1)
        extract[k] = v

syscalls_tracked = trace_list.split(",")
modes = {}
for mode in ("default_wine64", "win64_explicit", "win64_pure_amd64_pe32_dlls"):
    rc = int(open(os.path.join(out_dir, f"rc-{mode}.txt")).read().strip())
    stdout_text = open(os.path.join(out_dir, f"probe-{mode}.log"), encoding="utf-8", errors="replace").read()
    diag_text = open(os.path.join(out_dir, f"probe-{mode}-diag.log"), encoding="utf-8", errors="replace").read()
    strace_path = os.path.join(out_dir, f"probe-{mode}-strace.log")
    strace_text = open(strace_path, encoding="utf-8", errors="replace").read() if os.path.exists(strace_path) else ""

    markers = {}
    for line in stdout_text.splitlines():
        if line.startswith("WOW64_PE32_"):
            parts = line.split()
            kv = dict(tok.split("=", 1) for tok in parts[1:] if "=" in tok)
            markers.setdefault(parts[0], []).append(kv)

    counts = {}
    for sc in syscalls_tracked:
        counts[sc] = len(re.findall(rf"\b{re.escape(sc)}\(", strace_text))
    counts["mmap_MAP_32BIT"] = len(re.findall(r"\bmmap\([^)]*MAP_32BIT", strace_text))
    counts["modify_ldt_ENOSYS"] = len(re.findall(r"\bmodify_ldt\(.*ENOSYS", strace_text))
    counts["arch_prctl_ARCH_SET_FS"] = len(re.findall(r"\barch_prctl\(ARCH_SET_FS", strace_text))
    counts["arch_prctl_ARCH_SET_GS"] = len(re.findall(r"\barch_prctl\(ARCH_SET_GS", strace_text))
    counts["sigsegv"] = len(re.findall(r"--- SIGSEGV", strace_text))
    counts["sigill"] = len(re.findall(r"--- SIGILL", strace_text))
    counts["sigbus"] = len(re.findall(r"--- SIGBUS", strace_text))
    counts["enosys_total"] = len(re.findall(r"= -1 ENOSYS", strace_text))
    counts["unshare_CLONE_NEWUSER"] = len(re.findall(r"\bunshare\([^)]*CLONE_NEWUSER", strace_text))

    for p in (strace_path, os.path.join(out_dir, f"probe-{mode}-debug.log")):
        if os.path.exists(p):
            os.remove(p)

    modes[mode] = {
        "rc": rc,
        "pe32Executed": "WOW64_PE32_INIT" in markers,
        "pe32Passed": any(m.get("status") == "0" for m in markers.get("WOW64_PE32_EXIT", [])),
        "markers": markers,
        "straceCounts": counts,
        "diagSampleLines": diag_text.splitlines()[:25],
    }

neg_ok = (not modes["win64_explicit"]["pe32Executed"])
pos = modes["win64_pure_amd64_pe32_dlls"]
verdict = (
    "pure_amd64_plus_i386_windows_dlls_PASS_no_modify_ldt"
    if (pos["pe32Passed"] and pos["straceCounts"]["modify_ldt"] == 0)
    else (
        "pure_amd64_plus_i386_windows_dlls_PASS_uses_modify_ldt"
        if pos["pe32Passed"]
        else "pure_amd64_plus_i386_windows_dlls_FAILED"
    )
)

report = {
    "schema": "kwfex-wow64-steam-gaps-report/v2",
    "scope": "ci_debian_trixie_amd64_only_gap_isolation",
    "perfClaimAllowed": False,
    "wineVersion": wine_ver,
    "dpkgArch": arch,
    "negativeControlBlockedWithoutI386Windows": neg_ok,
    "empiricalWoW64Verdict": verdict,
    "i386WindowsExtract": extract,
    "wine64Layout": layout,
    "modes": modes,
    "layerGapMatrix": {
        "layerA_pe64_standalone": {
            "status": "working",
            "evidence": [
                "wasys#43 @ 14027eca (Wine64 PE32+ GUI/GL/Vulkan/safe WinMM)",
                "wasys#44 @ 386f3de3 (open MIT PE32+ arcade GDI+OpenGL+external input+WinMM)",
                "Desktop kwfex#84 (52764025936) passed 4/4 live UP32+UP64 Wine 10 boots",
            ],
        },
        "layerB_wow64_pe32": {
            "status": verdict,
            "unkernel_3aa13b15": {
                "cs_0x33_0x23_switch": "implemented (src/x64/segment.zig:15-17,47; src/x64/decode.zig:617,627; src/x64/jit/tests.zig:2767-2769)",
                "set_thread_area_gdt_tls": "implemented GDT slots 12-14 (wasm-run-x86-64-user-space-beside-arm64.patch:1484-1486,6137-6167; src/x64/segment.zig:18-28)",
                "arch_prctl_fs_gs": "implemented x86-64 only (patch:5727-5751); ia32_arch_prctl returns -EINVAL (patch:31,6195-6198)",
                "map_32bit": "implemented below 2 GiB (patch:5991-5998)",
                "int80_sysenter_abi": "implemented (patch:40-41)",
                "modify_ldt_and_ti1_selectors": "GAP: modify_ldt returns -ENOSYS (patch:30,2916,3074); src/x64/segment.zig:12 rejects TI=1 LDT selectors",
            },
        },
        "layerC_proton_standalone_no_steam": {
            "status": "blocked_by_vk_icd_and_media_gaps",
            "gaps": [
                "DXVK 2.x hard-blocked on Vulkan 1.3, VK_KHR_synchronization2, VK_EXT_robustness2, EDS2/3, geometryShader, fillModeNonSolid (Z3-VK-ICD-DXVK-AUDIT-20261230.md)",
                "DXVK 1.10.3 blocked on geometryShader & fillModeNonSolid (d3d9_device.cpp:3895,3910,3919; d3d11_device.cpp:1933,1961,1983,2005-08)",
                "vkd3d-proton hard-blocked on bufferDeviceAddress=0, descriptorIndexing=0, shaderInt64=0, sync2 missing",
                "fsync/esync depend on futex_waitv / eventfd2 (syscall table entries present in unkernel 3aa13b15 patch:2767,2881,3210,3282; runtime kernel config dependent)",
                "winegstreamer.dll/.so bridges ship in trixie wine64, but GStreamer codec plugins are absent in minimal images",
            ],
        },
        "layerD_steam_client_pressure_vessel": {
            "status": "deferred_out_of_scope",
            "gaps": [
                "bwrap / pressure-vessel requires unprivileged user namespaces (CLONE_NEWUSER), mount namespaces, and seccomp filter support",
                "32-bit steam.exe + multi-process Chromium/CEF store/overlay inside browser Wasm requires massive memory/IPC overhead",
                "Requires Steam login & proprietary client/assets (explicitly out of scope for open CI)",
            ],
        },
    },
}
with open(os.path.join(out_dir, "wow64-steam-gaps-report.json"), "w", encoding="utf-8") as fh:
    json.dump(report, fh, indent=2)
print("WOW64_GAP_REPORT_V2_OK", verdict, "neg_ok=", neg_ok, "i386_win_mib=", extract.get("I386_WINDOWS_MIB"), "pos_sc=", json.dumps({k: pos["straceCounts"][k] for k in ("modify_ldt", "set_thread_area", "arch_prctl_ARCH_SET_FS", "arch_prctl_ARCH_SET_GS", "mmap_MAP_32BIT", "futex_waitv", "eventfd2", "sigsegv")}))
PY
