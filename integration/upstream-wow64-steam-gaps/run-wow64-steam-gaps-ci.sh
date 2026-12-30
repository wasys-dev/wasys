#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Empirical WoW64 (PE32 i386) + Steam/Proton layer gap probe inside debian:trixie-slim (amd64).
#   1) Negative controls (pure amd64-only, NO i386-windows/*.dll): default_wine64, win64_explicit
#   2) Full pure-amd64 + extracted i386-windows/*.dll ONLY (ZERO libc6:i386, ZERO i386-unix/*.so):
#      - win64_pure_amd64_pe32_dlls (console)
#      - win64_gui_full (zero-X11 winewayland.drv + ALSA type file + strace -f + openat capture)
#   3) Pruned minimal i386-windows/ (ONLY files actually opened across wineboot+console+--gui):
#      - win64_gui_pruned (fresh prefix, zero-X11 winewayland.drv + ALSA type file + strace -f)
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
pe32_exe=${1:?path to pe32_wow64_probe.exe}
out_dir=${2:?output dir}
mkdir -p "$out_dir"
trap 'chmod -R a+rX "$out_dir" || true' EXIT

apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  wine64 libasound2t64 libwayland-client0 libwayland-egl1 libxkbcommon0 libxkbregistry0 \
  libx11-6 libxext6 libegl1 libgl1 libgl1-mesa-dri weston strace python3 ca-certificates file dpkg-dev > /dev/null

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
  for dll in \
    x86_64-windows/wow64.dll x86_64-windows/wow64cpu.dll x86_64-windows/wow64win.dll \
    x86_64-windows/ntdll.dll x86_64-windows/kernel32.dll \
    i386-windows/ntdll.dll i386-windows/kernel32.dll i386-windows/winmm.dll \
    i386-windows/opengl32.dll i386-windows/winevulkan.dll \
    x86_64-unix/winegstreamer.so x86_64-unix/winevulkan.so x86_64-windows/winegstreamer.dll; do
    [ -e "$WINE_ROOT/$dll" ] && echo "FILE $dll present=1" || echo "FILE $dll present=0"
  done
  dpkg-query -W -f='Package=${Package}\nVersion=${Version}\nDepends=${Depends}\nRecommends=${Recommends}\nSuggests=${Suggests}\n' wine64 2>/dev/null || true
  cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo "unprivileged_userns_clone=unavailable"
} > "$out_dir/wine64-layout.txt"

TRACE_LIST="modify_ldt,set_thread_area,get_thread_area,arch_prctl,mmap,clone,clone3,personality,seccomp,unshare,eventfd2"
if strace -e trace=futex_waitv true >/dev/null 2>&1; then
  TRACE_LIST="${TRACE_LIST},futex_waitv"
fi
echo "STRACE_FILTER=$TRACE_LIST"

write_asoundrc() {
  local raw_path=$1
  rm -f "$raw_path"
  cat > /root/.asoundrc <<EOF
pcm.!default {
    type file
    slave.pcm "null"
    file "$raw_path"
    format "raw"
    hint {
        show on
        description "CI WoW64 PE32 audio capture"
    }
}
ctl.!default {
    type null
}
EOF
}

run_console_probe() {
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
    WINEARCH=win64 WINEPREFIX="$prefix" WINEDLLOVERRIDES="mscoree,mshtml=" WINEDEBUG=+wow,+loaddll,+virtual,+seh \
      strace -f -qq -e "trace=${TRACE_LIST}" -o "$strace_log" \
      "$WINE_BIN" "$pe32_exe" > "$out_log" 2> "$dbg_log"
    rc=$?
  fi
  set -e
  if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi
  echo "$rc" > "$out_dir/rc-${mode}.txt"
  grep -i -E 'wow|i386|wine32|err:|could not load|failed|seh|syswow64' "$dbg_log" 2>/dev/null | head -n 40 > "$out_dir/probe-${mode}-diag.log" || true
  grep -E 'modify_ldt|set_thread_area|get_thread_area|MAP_32BIT|ENOSYS|futex_waitv|eventfd2|seccomp|unshare|--- SIG(SEGV|ILL|BUS|ABRT)' "$strace_log" 2>/dev/null | head -n 80 > "$sys_hits" || true
  cat "$out_log" || true
  echo "MODE_${mode}_RC=$rc"
  rm -rf "$prefix"
}

run_gui_probe() {
  local mode=$1
  local track_openat=$2
  local prefix="/tmp/wow64-pfx-${mode}"
  local out_log="$out_dir/probe-${mode}.log"
  local dbg_log="$out_dir/probe-${mode}-debug.log"
  local strace_log="$out_dir/probe-${mode}-strace.log"
  local sys_hits="$out_dir/probe-${mode}-syscalls.log"
  local raw="$out_dir/sfx-${mode}.raw"
  local openat_log="/tmp/openat-${mode}.log"

  rm -rf "$prefix" /tmp/wl-rt "$openat_log"
  mkdir -p "$prefix" /tmp/wl-rt
  chmod 700 /tmp/wl-rt
  write_asoundrc "$raw"

  echo "=== RUN GUI MODE: $mode (track_openat=$track_openat) ==="
  if [ "$track_openat" = "1" ]; then
    strace -f -qq -e trace=openat -o "$openat_log" env WINEARCH=win64 WINEPREFIX="$prefix" WINEDLLOVERRIDES="mscoree,mshtml=" WINEDEBUG=-all \
      "$WINE_BIN" wineboot --init > /dev/null 2>&1 || true
    # Collect exact filenames opened from i386-windows during wineboot.
    grep 'i386-windows/' "$openat_log" > /tmp/openat-hits-boot.log || true
    rm -f "$openat_log"
  else
    WINEARCH=win64 WINEPREFIX="$prefix" WINEDLLOVERRIDES="mscoree,mshtml=" WINEDEBUG=-all \
      "$WINE_BIN" wineboot --init > /dev/null 2>&1 || true
  fi
  WINEARCH=win64 WINEPREFIX="$prefix" WINEDLLOVERRIDES="mscoree,mshtml=" WINEDEBUG=-all \
    "$WINE_BIN" reg add 'HKCU\Software\Wine\Drivers' /v Graphics /t REG_SZ /d wayland /f > /dev/null 2>&1 || true
  if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi

  XDG_RUNTIME_DIR=/tmp/wl-rt weston --backend=headless-backend.so --socket=kw-wow64-wl --width=640 --height=480 > "$out_dir/weston-${mode}.log" 2>&1 &
  WESTON_PID=$!
  for _ in $(seq 1 50); do [ -S /tmp/wl-rt/kw-wow64-wl ] && break; sleep 0.1; done

  local trace_expr="$TRACE_LIST"
  [ "$track_openat" = "1" ] && trace_expr="${TRACE_LIST},openat"

  set +e
  if [ "$track_openat" = "1" ]; then
    # Also run console probe once in this prefix under openat tracking for complete union allowlist.
    env -u DISPLAY XDG_RUNTIME_DIR=/tmp/wl-rt WAYLAND_DISPLAY=kw-wow64-wl \
      WINEARCH=win64 WINEPREFIX="$prefix" WINEDLLOVERRIDES="mscoree,mshtml=" WINEDEBUG=+loaddll \
      strace -f -qq -e trace=openat -o /tmp/openat-console.log \
      "$WINE_BIN" "$pe32_exe" > /dev/null 2> /tmp/loaddll-console.log || true
    grep 'i386-windows/' /tmp/openat-console.log > /tmp/openat-hits-console.log || true
    rm -f /tmp/openat-console.log /tmp/loaddll-console.log
  fi

  env -u DISPLAY XDG_RUNTIME_DIR=/tmp/wl-rt WAYLAND_DISPLAY=kw-wow64-wl \
    WINEARCH=win64 WINEPREFIX="$prefix" WINEDLLOVERRIDES="mscoree,mshtml=" WINEDEBUG=+waylanddrv,+loaddll \
    strace -f -qq -e "trace=${trace_expr}" -o "$strace_log" \
    "$WINE_BIN" "$pe32_exe" --gui > "$out_log" 2> "$dbg_log"
  rc=$?
  set -e

  kill "$WESTON_PID" 2>/dev/null || true
  wait "$WESTON_PID" 2>/dev/null || true
  if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi

  echo "$rc" > "$out_dir/rc-${mode}.txt"
  wl_lines=$(grep -c ':waylanddrv:' "$dbg_log" || true)
  echo "$wl_lines" > "$out_dir/wl-${mode}.txt"
  if [ "$track_openat" = "1" ]; then
    grep 'i386-windows/' "$strace_log" > /tmp/openat-hits-gui.log || true
  fi
  grep -i -E 'wow|i386|err:|could not load|failed|seh|syswow64|build_module.*wow64' "$dbg_log" 2>/dev/null | head -n 40 > "$out_dir/probe-${mode}-diag.log" || true
  grep -E 'modify_ldt|set_thread_area|get_thread_area|MAP_32BIT|ENOSYS|futex_waitv|eventfd2|seccomp|unshare|--- SIG(SEGV|ILL|BUS|ABRT)' "$strace_log" 2>/dev/null | head -n 80 > "$sys_hits" || true
  cat "$out_log" || true
  echo "MODE_${mode}_RC=$rc WAYLANDDRV_LINES=$wl_lines"
  rm -rf "$prefix" /tmp/wl-rt /root/.asoundrc
}

# 1) Negative controls (pure amd64-only without i386-windows/*.dll).
run_console_probe "default_wine64"
run_console_probe "win64_explicit"

# 2) Extract ONLY i386-windows/*.dll from libwine:i386 .deb (ZERO install, ZERO libc6:i386, ZERO i386-unix/*.so).
echo "=== EXTRACTING PE32 i386-windows/*.dll ONLY ==="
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
rm -rf /tmp/wow64-dl /tmp/wow64-ext

FULL_FILES=$(find "$WINE_ROOT/i386-windows" -maxdepth 1 -type f | wc -l)
FULL_BYTES=$(du -sb "$WINE_ROOT/i386-windows" | awk '{print $1}')
FULL_MIB=$(python3 -c "print(round($FULL_BYTES / (1024 * 1024), 2))")
I386_INSTALLED=$(dpkg-query -W -f='${Package}:${Architecture} ${Status}\n' 2>/dev/null | grep ':i386 ' | grep -c 'install ok installed' || true)
I386_UNIX_PRESENT=0
[ -d "$WINE_ROOT/i386-unix" ] && I386_UNIX_PRESENT=1
[ "$I386_INSTALLED" = "0" ] || { echo "ERROR: unexpected :i386 packages installed" >&2; exit 1; }
[ "$I386_UNIX_PRESENT" = "0" ] || { echo "ERROR: i386-unix must NOT exist" >&2; exit 1; }

# Full pure-amd64 + i386-windows/*.dll tests (console + GUI with openat tracking).
run_console_probe "win64_pure_amd64_pe32_dlls"
run_gui_probe "win64_gui_full" "1"

# 3) Build pruned minimal i386-windows/ allowlist from exact kernel openat hits!
python3 - "$WINE_ROOT/i386-windows" "$out_dir/i386-windows-minimal-allowlist.txt" <<'PY'
import os, re, sys

win_dir, out_list = sys.argv[1], sys.argv[2]
avail = {name.lower(): name for name in os.listdir(win_dir) if os.path.isfile(os.path.join(win_dir, name))}
needed = set()
pat = re.compile(r'i386-windows/([^"\s]+)')
for p in ("/tmp/openat-hits-boot.log", "/tmp/openat-hits-console.log", "/tmp/openat-hits-gui.log"):
    if not os.path.exists(p):
        continue
    for line in open(p, encoding="utf-8", errors="replace"):
        if "ENOENT" in line:
            continue
        for m in pat.findall(line):
            base = os.path.basename(m).lower()
            if base in avail:
                needed.add(avail[base])

# Always include core wow64/pe32 loader DLLs if present.
for must in ("ntdll.dll", "kernel32.dll", "kernelbase.dll", "apisetschema.dll"):
    if must in avail:
        needed.add(avail[must])

with open(out_list, "w", encoding="utf-8") as fh:
    for name in sorted(needed):
        sz = os.path.getsize(os.path.join(win_dir, name))
        fh.write(f"{name} {sz}\n")
print(f"PRUNED_ALLOWLIST_COUNT={len(needed)}")
PY
rm -f /tmp/openat-hits-boot.log /tmp/openat-hits-console.log /tmp/openat-hits-gui.log

# Swap full i386-windows/ aside and install ONLY the pruned allowlist!
rm -rf /tmp/i386-windows-full-bak
mv "$WINE_ROOT/i386-windows" /tmp/i386-windows-full-bak
mkdir -p "$WINE_ROOT/i386-windows"
while read -r fname _sz; do
  [ -n "$fname" ] || continue
  cp -a "/tmp/i386-windows-full-bak/$fname" "$WINE_ROOT/i386-windows/$fname"
done < "$out_dir/i386-windows-minimal-allowlist.txt"

PRUNED_FILES=$(find "$WINE_ROOT/i386-windows" -maxdepth 1 -type f | wc -l)
PRUNED_BYTES=$(du -sb "$WINE_ROOT/i386-windows" | awk '{print $1}')
PRUNED_MIB=$(python3 -c "print(round($PRUNED_BYTES / (1024 * 1024), 2))")
echo "I386_WINDOWS_PRUNED files=$PRUNED_FILES bytes=$PRUNED_BYTES mib=$PRUNED_MIB (full=$FULL_FILES files / $FULL_MIB MiB)"

{
  echo "DEB_FILE=$(basename "$DEB_FILE")"
  echo "DEB_BYTES=$DEB_BYTES"
  echo "SRC_I386_WIN=${SRC_I386_WIN#/tmp/wow64-ext}"
  echo "I386_WINDOWS_FULL_FILES=$FULL_FILES"
  echo "I386_WINDOWS_FULL_BYTES=$FULL_BYTES"
  echo "I386_WINDOWS_FULL_MIB=$FULL_MIB"
  echo "I386_WINDOWS_PRUNED_FILES=$PRUNED_FILES"
  echo "I386_WINDOWS_PRUNED_BYTES=$PRUNED_BYTES"
  echo "I386_WINDOWS_PRUNED_MIB=$PRUNED_MIB"
  echo "SKIPPED_I386_UNIX_FILES=$UNIX_FILES"
  echo "SKIPPED_I386_UNIX_BYTES=$UNIX_BYTES"
  echo "I386_UNIX_PRESENT_IN_WINE64=$I386_UNIX_PRESENT"
  echo "INSTALLED_I386_PACKAGES=$I386_INSTALLED"
} > "$out_dir/i386-windows-extract.txt"
cat "$out_dir/i386-windows-extract.txt"

# Verify fresh prefix + console + GUI + safe winmm audio on the PRUNED subset ONLY!
run_gui_probe "win64_gui_pruned" "0"
rm -rf /tmp/i386-windows-full-bak

python3 - "$out_dir" "$WINE_VER" "$ARCH" "$TRACE_LIST" <<'PY'
import hashlib, json, math, os, re, struct, sys

out_dir, wine_ver, arch, trace_list = sys.argv[1:5]

extract = {}
for line in open(os.path.join(out_dir, "i386-windows-extract.txt"), encoding="utf-8", errors="replace"):
    if "=" in line:
        k, v = line.strip().split("=", 1)
        extract[k] = v

allowlist = []
for line in open(os.path.join(out_dir, "i386-windows-minimal-allowlist.txt"), encoding="utf-8", errors="replace"):
    parts = line.strip().split()
    if len(parts) == 2:
        allowlist.append({"file": parts[0], "bytes": int(parts[1])})

def capture_stats(path):
    if not os.path.exists(path):
        return None
    data = open(path, "rb").read()
    n = len(data) // 2
    samples = struct.unpack(f"<{n}h", data[:n * 2]) if n else ()
    nonzero = sum(1 for s in samples if s != 0)
    rms = round(math.sqrt(sum(s * s for s in samples) / n), 2) if n else 0.0
    return {"bytes": len(data), "samples": n, "nonzeroSamples": nonzero, "rms": rms, "sha256": hashlib.sha256(data).hexdigest()}

syscalls_tracked = trace_list.split(",")
modes = {}
for mode in ("default_wine64", "win64_explicit", "win64_pure_amd64_pe32_dlls", "win64_gui_full", "win64_gui_pruned"):
    rc = int(open(os.path.join(out_dir, f"rc-{mode}.txt")).read().strip())
    stdout_text = open(os.path.join(out_dir, f"probe-{mode}.log"), encoding="utf-8", errors="replace").read()
    diag_text = open(os.path.join(out_dir, f"probe-{mode}-diag.log"), encoding="utf-8", errors="replace").read()
    strace_path = os.path.join(out_dir, f"probe-{mode}-strace.log")
    strace_text = open(strace_path, encoding="utf-8", errors="replace").read() if os.path.exists(strace_path) else ""
    wl_path = os.path.join(out_dir, f"wl-{mode}.txt")
    wl_lines = int(open(wl_path).read().strip()) if os.path.exists(wl_path) else None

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

    for p in (strace_path, os.path.join(out_dir, f"probe-{mode}-debug.log")):
        if os.path.exists(p):
            os.remove(p)

    sfx = capture_stats(os.path.join(out_dir, f"sfx-{mode}.raw"))
    gui_pass = "WOW64_PE32_GUI_PASS=1" in stdout_text
    modes[mode] = {
        "rc": rc,
        "waylanddrvLines": wl_lines,
        "pe32Executed": "WOW64_PE32_INIT" in markers,
        "pe32Passed": any(m.get("status") == "0" for m in markers.get("WOW64_PE32_EXIT", [])),
        "guiPassed": gui_pass,
        "sfxCapture": sfx,
        "markers": markers,
        "straceCounts": counts,
        "diagSampleLines": diag_text.splitlines()[:20],
    }

full_mib = float(extract["I386_WINDOWS_FULL_MIB"])
pruned_mib = float(extract["I386_WINDOWS_PRUNED_MIB"])
reduction = round((1.0 - pruned_mib / full_mib) * 100.0, 1) if full_mib else 0.0

gui_full = modes["win64_gui_full"]
gui_pruned = modes["win64_gui_pruned"]
verdict = (
    "pure_amd64_pruned_wow64_GUI_PASS_no_modify_ldt"
    if (gui_full["guiPassed"] and gui_pruned["guiPassed"] and gui_full["straceCounts"]["modify_ldt"] == 0 and gui_pruned["straceCounts"]["modify_ldt"] == 0)
    else "pure_amd64_wow64_GUI_partial_or_failed"
)

report = {
    "schema": "kwfex-wow64-steam-gaps-report/v3",
    "scope": "ci_debian_trixie_amd64_only_gap_isolation",
    "perfClaimAllowed": False,
    "wineVersion": wine_ver,
    "dpkgArch": arch,
    "negativeControlBlocked": not modes["win64_explicit"]["pe32Executed"],
    "empiricalWoW64Verdict": verdict,
    "i386WindowsFootprint": {
        "fullFiles": int(extract["I386_WINDOWS_FULL_FILES"]),
        "fullBytes": int(extract["I386_WINDOWS_FULL_BYTES"]),
        "fullMiB": full_mib,
        "prunedFiles": int(extract["I386_WINDOWS_PRUNED_FILES"]),
        "prunedBytes": int(extract["I386_WINDOWS_PRUNED_BYTES"]),
        "prunedMiB": pruned_mib,
        "reductionPct": reduction,
        "installedI386Packages": int(extract["INSTALLED_I386_PACKAGES"]),
        "i386UnixPresent": int(extract["I386_UNIX_PRESENT_IN_WINE64"]),
    },
    "prunedAllowlist": allowlist,
    "modes": modes,
}
with open(os.path.join(out_dir, "wow64-steam-gaps-report.json"), "w", encoding="utf-8") as fh:
    json.dump(report, fh, indent=2)
print("WOW64_GAP_REPORT_V3_OK", verdict, f"full={full_mib}MiB pruned={pruned_mib}MiB (-{reduction}%)")
PY
