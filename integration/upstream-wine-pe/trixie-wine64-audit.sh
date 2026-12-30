#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Runs inside debian:trixie-slim (amd64) to audit the minimal no-Steam, no-i386 Wine64 layer
# matching C3's test/vk/x86-root.sh --wayland Debian trixie base.
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
probe_exe=${1:?path to pe_scene_probe.exe}
out_dir=${2:?output dir}
mkdir -p "$out_dir"

apt-get update -qq
# Minimal no-Steam, no-i386 Wine64 + Vulkan + ALSA + Wayland client packages.
apt-get install -y -qq --no-install-recommends \
  wine64 libvulkan1 mesa-vulkan-drivers libasound2t64 libwayland-client0 \
  libx11-6 libxext6 libgl1 libgl1-mesa-dri binutils file python3 ca-certificates > /dev/null
rm -rf /var/lib/apt/lists/*

WINE_BIN=$(command -v wine64 || command -v wine || { [ -x /usr/lib/wine/wine64 ] && echo /usr/lib/wine/wine64; } || true)
[ -n "$WINE_BIN" ] || { echo "ERROR: wine64 binary not found" >&2; exit 1; }
WINE_VER=$("$WINE_BIN" --version)
DEBIAN_VER=$(cat /etc/debian_version 2>/dev/null || echo unknown)
ROOT_MB=$(du -sm /usr | awk '{print $1}')
echo "TRIXIE_DEBIAN_VERSION=$DEBIAN_VER WINE_VER=$WINE_VER USR_MB=$ROOT_MB"

dpkg-query -W -f='${Package}=${Version} (${Architecture})\n' | sort > "$out_dir/trixie-packages.txt"

python3 - "$out_dir" "$WINE_VER" "$DEBIAN_VER" "$ROOT_MB" "$WINE_BIN" <<'PY'
import glob, json, os, subprocess, sys

out_dir, wine_ver, deb_ver, root_mb, wine_bin = sys.argv[1:6]

def find_files(patterns):
    hits = set()
    for pat in patterns:
        for p in glob.glob(pat, recursive=True):
            if os.path.isfile(p) or os.path.islink(p):
                hits.add(p)
    return sorted(hits)

def dt_needed(path):
    if not os.path.isfile(path) or not path.endswith(".so"):
        return []
    try:
        out = subprocess.check_output(["readelf", "-d", path], stderr=subprocess.DEVNULL, text=True)
        return [line.split("[")[1].split("]")[0] for line in out.splitlines() if "(NEEDED)" in line and "[" in line]
    except Exception:
        return []

targets = {
    "winewayland_drv": find_files(["/usr/lib/**/winewayland*.so*", "/usr/lib/**/winewayland.drv"]),
    "winealsa_drv": find_files(["/usr/lib/**/winealsa*.so*", "/usr/lib/**/winealsa.drv"]),
    "winepulse_drv": find_files(["/usr/lib/**/winepulse*.so*", "/usr/lib/**/winepulse.drv"]),
    "winevulkan": find_files(["/usr/lib/**/winevulkan*.so*", "/usr/lib/**/winevulkan.dll"]),
    "wined3d": find_files(["/usr/lib/**/wined3d*.dll", "/usr/lib/**/wined3d*.so*"]),
    "libvkd3d": find_files(["/usr/lib/**/libvkd3d*.so*"]),
    "winex11_drv": find_files(["/usr/lib/**/winex11*.so*", "/usr/lib/**/winex11.drv"]),
}

driver_details = {}
for k, paths in targets.items():
    driver_details[k] = {
        "present": len(paths) > 0,
        "paths": paths,
        "dtNeeded": {p: dt_needed(p) for p in paths if p.endswith(".so")},
    }

pkg_lines = open(os.path.join(out_dir, "trixie-packages.txt"), encoding="utf-8").read().splitlines()
wine_pkgs = [l for l in pkg_lines if any(l.startswith(pfx) for pfx in ("wine", "libwine", "libvulkan", "libasound", "libwayland", "mesa-vulkan", "libgl1"))]

with open(os.path.join(out_dir, "trixie-drivers.json"), "w", encoding="utf-8") as fh:
    json.dump({
        "debianVersion": deb_ver,
        "wineVersion": wine_ver,
        "wineBin": wine_bin,
        "usrUnpackedMiB": int(root_mb),
        "totalPackageCount": len(pkg_lines),
        "keyPackages": wine_pkgs,
        "drivers": driver_details,
    }, fh, indent=2)
PY

export WINEARCH=win64
export WINEPREFIX=/tmp/trixie-wineprefix
export WINEDLLOVERRIDES="mscoree,mshtml="
rm -rf "$WINEPREFIX"
mkdir -p "$WINEPREFIX"

WINEDEBUG=-all "$WINE_BIN" wineboot --init > "$out_dir/trixie-wineboot.log" 2>&1 || true
WINEDEBUG=-all "$WINE_BIN" "$probe_exe" --headless-diag > "$out_dir/trixie-headless.log" 2>&1 || true
cat "$out_dir/trixie-headless.log"

WINEDEBUG=+virtual,+loaddll,+vulkan,+alsa "$WINE_BIN" "$probe_exe" --headless-diag > /dev/null 2> "$out_dir/trixie-winedebug-raw.log" || true
raw_lines=$(wc -l < "$out_dir/trixie-winedebug-raw.log")
virt_lines=$(grep -c ':virtual:' "$out_dir/trixie-winedebug-raw.log" || true)
load_lines=$(grep -c ':loaddll:' "$out_dir/trixie-winedebug-raw.log" || true)
vk_lines=$(grep -c ':vulkan:' "$out_dir/trixie-winedebug-raw.log" || true)
alsa_lines=$(grep -c ':alsa:' "$out_dir/trixie-winedebug-raw.log" || true)
echo "TRIXIE_WINEDEBUG raw=$raw_lines virtual=$virt_lines loaddll=$load_lines vulkan=$vk_lines alsa=$alsa_lines"
grep -E ':(virtual|loaddll|vulkan|alsa):' "$out_dir/trixie-winedebug-raw.log" | head -n 80 > "$out_dir/trixie-winedebug-sample.txt" || true
rm -f "$out_dir/trixie-winedebug-raw.log"

# Capture /proc/self/maps high-VA snapshot inside the same trixie container.
head -n 60 /proc/self/maps > "$out_dir/trixie-proc-maps.txt" || true

python3 - "$out_dir" "$raw_lines" "$virt_lines" "$load_lines" "$vk_lines" "$alsa_lines" <<'PY'
import json, os, sys
out_dir, raw_l, virt_l, load_l, vk_l, alsa_l = sys.argv[1:7]
drv = json.load(open(os.path.join(out_dir, "trixie-drivers.json"), encoding="utf-8"))
headless = open(os.path.join(out_dir, "trixie-headless.log"), encoding="utf-8", errors="replace").read().splitlines()
markers = [l for l in headless if l.startswith("WINE_PE_")]
report = {
    "schema": "kwfex-wine-trixie-layer-report/v1",
    "scope": "ci_debian_trixie_wine64_control_only",
    "perfClaimAllowed": False,
    "steamRequired": False,
    "i386Excluded": True,
    **drv,
    "winedebugTrace": {
        "channels": "+virtual,+loaddll,+vulkan,+alsa",
        "rawLines": int(raw_l),
        "virtualLines": int(virt_l),
        "loaddllLines": int(load_l),
        "vulkanLines": int(vk_l),
        "alsaLines": int(alsa_l),
    },
    "headlessMarkers": markers,
}
with open(os.path.join(out_dir, "wine-trixie-layer-report.json"), "w", encoding="utf-8") as fh:
    json.dump(report, fh, indent=2)
print("TRIXIE_LAYER_REPORT_PASS",
      f"wine={drv['wineVersion']}",
      f"usr_mib={drv['usrUnpackedMiB']}",
      f"wayland_drv={int(drv['drivers']['winewayland_drv']['present'])}",
      f"alsa_drv={int(drv['drivers']['winealsa_drv']['present'])}",
      f"winevulkan={int(drv['drivers']['winevulkan']['present'])}",
      f"libvkd3d={int(drv['drivers']['libvkd3d']['present'])}",
      f"debug_raw={raw_l}")
PY

WINESERVER=$(command -v wineserver || { [ -x /usr/lib/wine/wineserver64 ] && echo /usr/lib/wine/wineserver64; } || true)
if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi
rm -rf "$WINEPREFIX" || true
