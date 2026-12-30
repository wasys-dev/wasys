#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Empirical WoW64 (PE32 i386) + Steam/Proton layer gap probe inside debian:trixie-slim (amd64 ONLY).
# Explicitly does NOT run `dpkg --add-architecture i386` and does NOT install wine32:i386!
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
pe32_exe=${1:?path to pe32_wow64_probe.exe}
out_dir=${2:?output dir}
mkdir -p "$out_dir"
trap 'chmod -R a+rX "$out_dir" || true' EXIT

apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  wine64 libasound2t64 libwayland-client0 libgl1 libgl1-mesa-dri strace python3 ca-certificates file > /dev/null
rm -rf /var/lib/apt/lists/*

ARCH=$(dpkg --print-architecture)
FOREIGN=$(dpkg --print-foreign-architectures | tr '\n' ' ' | sed 's/ *$//')
echo "HOST_DPKG_ARCH=$ARCH FOREIGN_ARCHS=[$FOREIGN]"
[ "$ARCH" = "amd64" ] || { echo "ERROR: expected amd64 container, got $ARCH" >&2; exit 1; }
[ -z "$FOREIGN" ] || { echo "ERROR: expected zero foreign archs (no i386!), got $FOREIGN" >&2; exit 1; }

WINE_BIN=$(command -v wine64 || command -v wine || { [ -x /usr/lib/wine/wine64 ] && echo /usr/lib/wine/wine64; } || true)
WINESERVER=$(command -v wineserver || { [ -x /usr/lib/wine/wineserver64 ] && echo /usr/lib/wine/wineserver64; } || true)
[ -n "$WINE_BIN" ] || { echo "ERROR: wine64 not found" >&2; exit 1; }
WINE_VER=$("$WINE_BIN" --version)
echo "WOW64_CI_WINE_VER=$WINE_VER"

# Inventory Debian trixie amd64-only wine64 directories and WoW64 DLLs.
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

# Build strace filter supported by this kernel/strace version.
TRACE_LIST="modify_ldt,set_thread_area,get_thread_area,arch_prctl,mmap,personality,seccomp,unshare,eventfd2"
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
  rm -rf "$prefix"
  mkdir -p "$prefix"

  echo "=== RUN MODE: $mode ==="
  set +e
  if [ "$mode" = "win64_explicit" ]; then
    WINEARCH=win64 WINEPREFIX="$prefix" WINEDLLOVERRIDES="mscoree,mshtml=" WINEDEBUG=-all \
      "$WINE_BIN" wineboot --init > /dev/null 2>&1
    if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi
    WINEARCH=win64 WINEPREFIX="$prefix" WINEDLLOVERRIDES="mscoree,mshtml=" WINEDEBUG=+wow,+loaddll,+virtual,+seh \
      strace -f -qq -e "trace=${TRACE_LIST}" -o "$strace_log" \
      "$WINE_BIN" "$pe32_exe" > "$out_log" 2> "$dbg_log"
    rc=$?
  else
    WINEPREFIX="$prefix" WINEDLLOVERRIDES="mscoree,mshtml=" WINEDEBUG=+wow,+loaddll,+virtual,+seh \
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
  echo "--- stderr head (wow/err/missing) ---"
  grep -i -E 'wow|i386|wine32|err:|could not load|failed|seh' "$dbg_log" 2>/dev/null | head -n 40 > "$out_dir/probe-${mode}-diag.log" || true
  cat "$out_dir/probe-${mode}-diag.log" || true
  # Keep artifacts compact: trim huge debug/strace logs after summarizing inside Python.
  rm -rf "$prefix"
}

run_probe "default_wine64"
run_probe "win64_explicit"

python3 - "$out_dir" "$WINE_VER" "$ARCH" "$FOREIGN" "$TRACE_LIST" <<'PY'
import json, os, re, sys

out_dir, wine_ver, arch, foreign, trace_list = sys.argv[1:6]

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

syscalls_tracked = trace_list.split(",")
modes = {}
for mode in ("default_wine64", "win64_explicit"):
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
    counts["set_thread_area_calls"] = counts.get("set_thread_area", 0)
    counts["futex_waitv_calls"] = counts.get("futex_waitv", 0)
    counts["unshare_CLONE_NEWUSER"] = len(re.findall(r"\bunshare\([^)]*CLONE_NEWUSER", strace_text))

    # Drop giant raw logs after counting so CI artifact stays small & clean.
    for p in (strace_path, os.path.join(out_dir, f"probe-{mode}-debug.log")):
        if os.path.exists(p):
            os.remove(p)

    modes[mode] = {
        "rc": rc,
        "pe32Executed": "WOW64_PE32_INIT" in markers,
        "pe32Passed": any(m.get("status") == "0" for m in markers.get("WOW64_PE32_EXIT", [])),
        "markers": markers,
        "straceCounts": counts,
        "diagSampleLines": diag_text.splitlines()[:20],
    }

verdict = (
    "amd64_only_new_wow64_works_out_of_box"
    if any(m["pe32Passed"] for m in modes.values())
    else "amd64_only_missing_i386_or_new_wow64_blocked"
)

report = {
    "schema": "kwfex-wow64-steam-gaps-report/v1",
    "scope": "ci_debian_trixie_amd64_only_gap_isolation",
    "perfClaimAllowed": False,
    "wineVersion": wine_ver,
    "dpkgArch": arch,
    "foreignArchs": foreign,
    "empiricalWoW64Verdict": verdict,
    "wine64Layout": layout,
    "modes": modes,
    "layerGapMatrix": {
        "layerA_pe64_standalone": {
            "status": "working",
            "evidence": ["wasys#43 @ 14027eca (Wine64 PE32+ GUI/GL/Vulkan/safe WinMM)", "wasys#44 @ 386f3de3 (open MIT PE32+ arcade GDI+OpenGL+external input+WinMM)"],
        },
        "layerB_wow64_pe32": {
            "status": "tested_empirically_here",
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
                "fsync/esync depend on futex_waitv / eventfd2 (syscall table entries present in unkernel 3aa13b15 patch:2881,3282,2767,3210; runtime kernel config dependent)",
                "winegstreamer / proprietary media codecs absent in minimal Debian trixie wine64 image",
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
print("WOW64_GAP_REPORT_OK", verdict, json.dumps({k: {"rc": v["rc"], "pe32Passed": v["pe32Passed"], "exec": v["pe32Executed"]} for k, v in modes.items()}))
PY
