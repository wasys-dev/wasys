#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Runs inside debian:trixie-slim (amd64) with ZERO X11 (DISPLAY unset, winewayland.drv,
# weston --backend=headless-backend.so) + ALSA type file capture on the REAL open-source
# 3D game FTEQW (GPL-2.0) + LibreQuake v0.09-beta lite (BSD-3-Clause).
# Pins match pithings/unkernel @ 242405bba3ba617b63044c03e6d7d8ce53bf82f1 test/wine/apps/fetch.sh.
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
game_dir=${1:?directory containing fteqw64.exe and id1/}
out_dir=${2:?output dir}
mkdir -p "$out_dir"
trap 'chmod -R a+rX "$out_dir" || true' EXIT

apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  wine64 libasound2t64 libwayland-client0 libwayland-egl1 libxkbcommon0 libxkbregistry0 \
  libx11-6 libxext6 libegl1 libgl1 libgl1-mesa-dri weston python3 ca-certificates file binutils > /dev/null
rm -rf /var/lib/apt/lists/*

WINE_BIN=$(command -v wine64 || command -v wine || { [ -x /usr/lib/wine/wine64 ] && echo /usr/lib/wine/wine64; } || true)
WINESERVER=$(command -v wineserver || { [ -x /usr/lib/wine/wineserver64 ] && echo /usr/lib/wine/wineserver64; } || true)
[ -n "$WINE_BIN" ] || { echo "ERROR: wine64 not found" >&2; exit 1; }
WINE_VER=$("$WINE_BIN" --version)
echo "FTEQW_CI_WINE_VER=$WINE_VER"

FTE_EXE="$game_dir/fteqw64.exe"
[ -f "$FTE_EXE" ] || { echo "ERROR: missing $FTE_EXE" >&2; exit 1; }

# Record PE32+ metadata, exact imported DLLs, and pak0.pak map/demo inventory.
file "$FTE_EXE" > "$out_dir/pe-metadata.txt"
sha256sum "$FTE_EXE" > "$out_dir/SHA256SUMS"
objdump -p "$FTE_EXE" | awk '/DLL Name:/{print $3}' | sort -u > "$out_dir/fteqw64-dll-imports.txt"
cat "$out_dir/pe-metadata.txt"
echo "=== DLL IMPORTS ==="
cat "$out_dir/fteqw64-dll-imports.txt"

python3 - "$game_dir" "$out_dir/librequake-pak-inventory.json" <<'PY'
import glob, json, os, struct, sys

game_dir, out_json = sys.argv[1], sys.argv[2]
paks = sorted(glob.glob(os.path.join(game_dir, "**", "*.pak"), recursive=True))
maps, demos, pak_info = [], [], []
for p in paks:
    sz = os.path.getsize(p)
    entries = []
    with open(p, "rb") as fh:
        hdr = fh.read(12)
        if len(hdr) == 12 and hdr[:4] == b"PACK":
            dir_off, dir_len = struct.unpack("<II", hdr[4:12])
            fh.seek(dir_off)
            for _ in range(dir_len // 64):
                rec = fh.read(64)
                if len(rec) < 64:
                    break
                name = rec[:56].split(b"\0", 1)[0].decode("ascii", errors="ignore")
                if name.lower().endswith(".bsp") and name.lower().startswith("maps/"):
                    maps.append(os.path.splitext(os.path.basename(name))[0])
                elif name.lower().endswith(".dem"):
                    demos.append(os.path.splitext(os.path.basename(name))[0])
                entries.append(name)
    pak_info.append({"path": os.path.relpath(p, game_dir), "bytes": sz, "entries": len(entries)})

total_bytes = sum(
    os.path.getsize(os.path.join(dp, fn))
    for dp, _, fns in os.walk(game_dir)
    for fn in fns
)
inv = {
    "paks": pak_info,
    "maps": sorted(set(maps)),
    "demos": sorted(set(demos)),
    "totalUnpackedBytes": total_bytes,
    "totalUnpackedMiB": round(total_bytes / (1024 * 1024), 2),
}
with open(out_json, "w", encoding="utf-8") as fh:
    json.dump(inv, fh, indent=2)
print("PAK_INVENTORY", json.dumps({"paks": len(pak_info), "maps": inv["maps"][:10], "demos": inv["demos"][:10], "mib": inv["totalUnpackedMiB"]}))
PY

TARGET_MAP=$(python3 -c "import json; d=json.load(open('$out_dir/librequake-pak-inventory.json')); ms=d['maps']; print('start' if 'start' in ms else (ms[0] if ms else 'e1m1'))")
TARGET_DEM=$(python3 -c "import json; d=json.load(open('$out_dir/librequake-pak-inventory.json')); ds=d['demos']; print('demo1' if 'demo1' in ds else (ds[0] if ds else ''))")
echo "TARGET_MAP=$TARGET_MAP TARGET_DEM=$TARGET_DEM"

# Find base directory containing id1/pak0.pak.
BASE_DIR=$(python3 -c "import glob, os; ps=sorted(glob.glob('$game_dir/**/pak0.pak', recursive=True)); print(os.path.dirname(os.path.dirname(ps[0])) if ps else '$game_dir')")
ID1_DIR="$BASE_DIR/id1"
[ -d "$ID1_DIR" ] || { echo "ERROR: id1 dir not found under $game_dir" >&2; exit 1; }
echo "BASE_DIR=$BASE_DIR ID1_DIR=$ID1_DIR"

# Reproducible scene script: loads map, runs timerefresh, captures screenshots, dumps console, quits cleanly.
cat > "$ID1_DIR/ci_run.cfg" <<EOF
vid_renderer gl
vid_fullscreen 0
vid_width 320
vid_height 240
vid_restart
scr_screenshot_type png
s_nosound 0
s_volume 0.5
volume 0.5
map $TARGET_MAP
wait
wait
wait
wait
wait
wait
wait
wait
wait
wait
screenshot ci_frame_a
timerefresh
wait
wait
screenshot ci_frame_b
condump ci_console.log
quit
EOF

export WINEARCH=win64
export WINEPREFIX=/tmp/fteqw-wineprefix
export WINEDLLOVERRIDES="mscoree,mshtml="
rm -rf "$WINEPREFIX" /tmp/wl-rt "$out_dir/sfx-fteqw.raw"
mkdir -p "$WINEPREFIX" /tmp/wl-rt
chmod 700 /tmp/wl-rt

cat > /root/.asoundrc <<EOF
pcm.!default {
    type file
    slave.pcm "null"
    file "$out_dir/sfx-fteqw.raw"
    format "raw"
    hint {
        show on
        description "CI FTEQW audio capture"
    }
}
ctl.!default {
    type null
}
EOF

WINEDEBUG=-all "$WINE_BIN" wineboot --init > /dev/null 2>&1 || true
WINEDEBUG=-all "$WINE_BIN" reg add 'HKCU\Software\Wine\Drivers' /v Graphics /t REG_SZ /d wayland /f > /dev/null 2>&1 || true
if [ -n "$WINESERVER" ]; then WINEPREFIX="$WINEPREFIX" "$WINESERVER" -k || true; WINEPREFIX="$WINEPREFIX" "$WINESERVER" -w || true; fi

XDG_RUNTIME_DIR=/tmp/wl-rt weston --backend=headless-backend.so --socket=kw-fteqw-wl --width=640 --height=480 > "$out_dir/weston.log" 2>&1 &
WESTON_PID=$!
for _ in $(seq 1 50); do [ -S /tmp/wl-rt/kw-fteqw-wl ] && break; sleep 0.1; done

echo "=== RUNNING fteqw64.exe + LibreQuake (zero-X11 winewayland.drv + GL + ALSA) ==="
set +e
env -u DISPLAY XDG_RUNTIME_DIR=/tmp/wl-rt WAYLAND_DISPLAY=kw-fteqw-wl \
  LIBGL_ALWAYS_SOFTWARE=1 \
  WINEDEBUG=+waylanddrv \
  timeout -k 5 90 "$WINE_BIN" "$FTE_EXE" \
    -basedir "Z:${BASE_DIR}" -window -width 320 -height 240 -nosplash \
    +set vid_renderer gl +set s_nosound 0 +set con_logname ci_fteqw.log \
    +exec ci_run.cfg \
    > "$out_dir/fteqw-stdout.log" 2> "$out_dir/fteqw-debug.log"
rc=$?
set -e

kill "$WESTON_PID" 2>/dev/null || true
wait "$WESTON_PID" 2>/dev/null || true
if [ -n "$WINESERVER" ]; then WINEPREFIX="$WINEPREFIX" "$WINESERVER" -k || true; WINEPREFIX="$WINEPREFIX" "$WINESERVER" -w || true; fi

wl_lines=$(grep -c ':waylanddrv:' "$out_dir/fteqw-debug.log" || true)
rm -f "$out_dir/fteqw-debug.log"
echo "FTEQW_RC=$rc WAYLANDDRV_LINES=$wl_lines"

# Collect any generated screenshots and console dumps.
find "$BASE_DIR" -maxdepth 4 -type f \( -iname 'ci_frame*.png' -o -iname 'ci_frame*.tga' -o -iname 'ci_frame*.pcx' -o -iname 'ci_frame*.jpg' \) -exec cp -v {} "$out_dir"/ \; || true
find "$BASE_DIR" -maxdepth 4 -type f \( -iname 'ci_console.log' -o -iname 'ci_fteqw.log' -o -iname 'qconsole.log' \) -exec cp -v {} "$out_dir"/ \; || true
echo "--- stdout tail ---"
tail -n 30 "$out_dir/fteqw-stdout.log" || true
if [ -f "$out_dir/ci_console.log" ]; then
  echo "--- ci_console.log tail ---"
  tail -n 40 "$out_dir/ci_console.log" || true
fi

python3 - "$out_dir" "$rc" "$WINE_VER" "$wl_lines" "$TARGET_MAP" "$TARGET_DEM" <<'PY'
import glob, hashlib, json, math, os, re, struct, sys

out_dir, rc, wine_ver, wl_lines, target_map, target_dem = sys.argv[1], int(sys.argv[2]), sys.argv[3], int(sys.argv[4]), sys.argv[5], sys.argv[6]

inv = json.load(open(os.path.join(out_dir, "librequake-pak-inventory.json")))
imports = [l.strip() for l in open(os.path.join(out_dir, "fteqw64-dll-imports.txt")) if l.strip()]
exe_sha = open(os.path.join(out_dir, "SHA256SUMS")).read().split()[0]

shots = []
for p in sorted(glob.glob(os.path.join(out_dir, "ci_frame*.*"))):
    raw = open(p, "rb").read()
    # Non-trivial compressed/uncompressed check: byte entropy proxy via distinct byte values.
    distinct_bytes = len(set(raw))
    shots.append({
        "file": os.path.basename(p),
        "bytes": len(raw),
        "distinctByteValues": distinct_bytes,
        "sha256": hashlib.sha256(raw).hexdigest(),
    })

sfx_info = None
sfx_path = os.path.join(out_dir, "sfx-fteqw.raw")
if os.path.exists(sfx_path):
    data = open(sfx_path, "rb").read()
    n = len(data) // 2
    samples = struct.unpack(f"<{n}h", data[:n * 2]) if n else ()
    nonzero = sum(1 for s in samples if s != 0)
    rms = round(math.sqrt(sum(s * s for s in samples) / n), 2) if n else 0.0
    sfx_info = {"bytes": len(data), "samples": n, "nonzeroSamples": nonzero, "rms": rms, "sha256": hashlib.sha256(data).hexdigest()}

con_text = ""
for cname in ("ci_console.log", "ci_fteqw.log", "qconsole.log", "fteqw-stdout.log"):
    cp = os.path.join(out_dir, cname)
    if os.path.exists(cp):
        con_text += "\n" + open(cp, encoding="utf-8", errors="replace").read()

timerefresh_match = re.findall(r"([0-9]+\.[0-9]+\s+seconds\s*\([0-9]+\.[0-9]+\s+fps\))", con_text, flags=re.I)
gl_renderer_match = re.findall(r"GL_RENDERER:\s*(.+)", con_text)
gl_version_match = re.findall(r"GL_VERSION:\s*(.+)", con_text)

manifest = {
    "schema": "kwfex-abi10-open-game-manifest/v1",
    "unkernelPin": "242405bba3ba617b63044c03e6d7d8ce53bf82f1",
    "abi": 10,
    "scope": "ci_host_wine64_control_only",
    "perfClaimAllowed": False,
    "game": {
        "name": "FTEQW + LibreQuake",
        "engine": "FTEQW 2025-09-27 (c781d13)",
        "engineLicense": "GPL-2.0-or-later",
        "assets": "LibreQuake v0.09-beta (lite, minus music/branding)",
        "assetsLicense": "BSD-3-Clause",
        "proprietaryAssets": False,
        "steamRequired": False,
        "pins": {
            "fteqw_win64": {
                "file": "fteqw-win64-c781d13.zip",
                "url": "https://github.com/fte-team/fteqw/releases/download/2025-09-27/fteqw-win64-c781d13.zip",
                "sha256": "7da75f5f6a64ee8f988507bccb0081d58e119947b3132d583273840c19cc3fa9",
                "exeSha256": exe_sha,
            },
            "fteqw_win32": {
                "file": "fteqw-win32-c781d13.zip",
                "url": "https://github.com/fte-team/fteqw/releases/download/2025-09-27/fteqw-win32-c781d13.zip",
                "sha256": "f661a1960b243bfd736e862fbde5e075b4366232427be2da964762ce4625b77e",
            },
            "librequake_lite": {
                "file": "librequake-0.09-beta-lite.zip",
                "url": "https://github.com/lavenderdotpet/LibreQuake/releases/download/v0.09-beta/lite.zip",
                "sha256": "428e736b2f01d953e09a08c60bee975bdc4a0ac2219e97fa095c8af41754da83",
            },
        },
        "targetMap": target_map,
        "availableDemo": target_dem or None,
        "inventory": inv,
        "dllImportsX64": imports,
    },
    "unkernel242405bbCompatibility": {
        "apis": {
            "opengl": "vid_renderer gl (wined3d/virgl/WebGL2; ok on i686 & x86_64 per MANIFEST.md)",
            "vulkan": "vid_renderer vk (kwvk WebGPU; ok on x86_64 & i686 per MANIFEST.md)",
            "d3d9_dxvk_1_10_3": "vid_renderer d3d9 with kw-dxvk dxvk-1 (DXVK 1.10.3 on kwvk; ok per .agents/wine.md)",
            "d3d11_dxvk_1_10_3": "vid_renderer d3d11 with kw-dxvk dxvk-1 (DXVK 1.10.3 FL 11_0 on kwvk; ok per .agents/wine.md)",
        },
        "flavourSplit": {
            "native_x86_64": ["wow64 (new WoW64, x86 front end)", "amd64 (classic WoW64, x86 front end)", "proton-x86_64 (GE-Proton11-20 x86-64, x86 front end)"],
            "arm64_fex_ge_proton": ["proton-arm64 (GE-Proton11-20 arm64 + FEX; arm64 Wine, FEX translates x86-64/i386 fteqw)"],
            "wow64_32bit": ["fteqw.exe (i686) works on wow64, amd64, i386, proton-x86_64, proton-arm64"],
        },
        "browserRunnerCommands": {
            "gl": f"kw-wine <flavour> fteqw64.exe -basedir . -window -width 640 -height 480 +set vid_renderer gl +map {target_map}",
            "vk": f"kw-wine <flavour> fteqw64.exe -basedir . -window -width 640 -height 480 +set vid_renderer vk +map {target_map}",
            "d3d9_dxvk1": f"kw-dxvk <flavour> dxvk-1 && kw-wine <flavour> fteqw64.exe -basedir . -window -width 640 -height 480 +set vid_renderer d3d9 +map {target_map}",
            "d3d11_dxvk1": f"kw-dxvk <flavour> dxvk-1 && kw-wine <flavour> fteqw64.exe -basedir . -window -width 640 -height 480 +set vid_renderer d3d11 +map {target_map}",
        },
    },
    "hostControlResults": {
        "wineVersion": wine_ver,
        "displayUnset": True,
        "rc": rc,
        "waylanddrvLines": wl_lines,
        "screenshots": shots,
        "timerefresh": timerefresh_match[:5],
        "glRenderer": gl_renderer_match[:2],
        "glVersion": gl_version_match[:2],
        "sfxCapture": sfx_info,
    },
}
with open(os.path.join(out_dir, "abi10-open-game-manifest.json"), "w", encoding="utf-8") as fh:
    json.dump(manifest, fh, indent=2)

assert rc == 0, f"fteqw64 exited {rc} (expected 0)"
assert wl_lines > 0, f"expected winewayland.drv activity, got {wl_lines}"
assert len(shots) >= 1 and shots[0]["bytes"] > 1000 and shots[0]["distinctByteValues"] > 20, shots
print("ABI10_OPEN_GAME_CI_PASS", json.dumps({"rc": rc, "wl": wl_lines, "shots": len(shots), "timerefresh": timerefresh_match[:1], "sfxBytes": sfx_info["bytes"] if sfx_info else 0, "sfxRms": sfx_info["rms"] if sfx_info else 0}))
PY

rm -rf "$WINEPREFIX" /tmp/wl-rt /root/.asoundrc || true
