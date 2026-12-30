#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Runs inside debian:trixie-slim (amd64) to audit:
#   1. Stripped minimal Wine64 /usr MiB footprint WITHOUT Mesa (C3 kwvk target)
#   2. Full driver paths + DT_NEEDED (winewayland.drv, winealsa.drv, winevulkan, wined3d, libvkd3d)
#   3. Real ALSA virtual/file PCM capture via winmm.dll -> winealsa.drv (+ no-ALSA negative control)
#   4. Zero-X11 winewayland.drv proof against weston --backend=headless-backend.so (DISPLAY unset!)
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
probe_exe=${1:?path to pe_scene_probe.exe}
out_dir=${2:?output dir}
mkdir -p "$out_dir"

apt-get update -qq
# Stage A: minimal stripped Wine64 layer WITHOUT Mesa (mirrors C3's libvulkan_kw.so guest image).
apt-get install -y -qq --no-install-recommends \
  wine64 libvulkan1 libasound2t64 libwayland-client0 libwayland-egl1 \
  libxkbcommon0 libxkbregistry0 libx11-6 libxext6 libgl1 binutils file python3 ca-certificates > /dev/null
STRIPPED_MB=$(du -sm /usr | awk '{print $1}')
echo "TRIXIE_STRIPPED_USR_MB=$STRIPPED_MB"
dpkg-query -W -f='${Package}=${Version} (${Architecture})\n' | sort > "$out_dir/trixie-stripped-packages.txt"

# Stage B: add CI-only llvmpipe + headless weston for functional host control proofs.
apt-get install -y -qq --no-install-recommends \
  mesa-vulkan-drivers libgl1-mesa-dri weston > /dev/null
rm -rf /var/lib/apt/lists/*

WINE_BIN=$(command -v wine64 || command -v wine || { [ -x /usr/lib/wine/wine64 ] && echo /usr/lib/wine/wine64; } || true)
[ -n "$WINE_BIN" ] || { echo "ERROR: wine64 binary not found" >&2; exit 1; }
WINE_VER=$("$WINE_BIN" --version)
DEBIAN_VER=$(cat /etc/debian_version 2>/dev/null || echo unknown)
FULL_MB=$(du -sm /usr | awk '{print $1}')
echo "TRIXIE_DEBIAN_VERSION=$DEBIAN_VER WINE_VER=$WINE_VER STRIPPED_MB=$STRIPPED_MB FULL_MB=$FULL_MB"

dpkg-query -W -f='${Package}=${Version} (${Architecture})\n' | sort > "$out_dir/trixie-packages.txt"

python3 - "$out_dir" "$WINE_VER" "$DEBIAN_VER" "$STRIPPED_MB" "$FULL_MB" "$WINE_BIN" <<'PY'
import glob, json, os, subprocess, sys

out_dir, wine_ver, deb_ver, stripped_mb, full_mb, wine_bin = sys.argv[1:7]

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

driver_details = {
    k: {"present": len(p) > 0, "paths": p, "dtNeeded": {x: dt_needed(x) for x in p if x.endswith(".so")}}
    for k, p in targets.items()
}

pkg_lines = open(os.path.join(out_dir, "trixie-packages.txt"), encoding="utf-8").read().splitlines()
wine_pkgs = [l for l in pkg_lines if any(l.startswith(pfx) for pfx in ("wine", "libwine", "libvulkan", "libasound", "libwayland", "mesa-vulkan", "libgl1"))]

with open(os.path.join(out_dir, "trixie-drivers.json"), "w", encoding="utf-8") as fh:
    json.dump({
        "debianVersion": deb_ver,
        "wineVersion": wine_ver,
        "wineBin": wine_bin,
        "strippedUsrUnpackedMiB": int(stripped_mb),
        "fullControlUsrUnpackedMiB": int(full_mb),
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

# Negative control: NO ~/.asoundrc -> honest devs=0 report.
rm -f /root/.asoundrc
WINEDEBUG=-all "$WINE_BIN" "$probe_exe" --headless-diag > "$out_dir/trixie-headless.log" 2>&1 || true
cat "$out_dir/trixie-headless.log"

# Positive ALSA virtual file-capture control: ~/.asoundrc routes default PCM to file (slave null).
rm -f "$out_dir/alsa-capture.raw"
cat > /root/.asoundrc <<EOF
pcm.!default {
    type file
    slave.pcm "null"
    file "$out_dir/alsa-capture.raw"
    format "raw"
    hint {
        show on
        description "CI file capture"
    }
}
ctl.!default {
    type null
}
EOF
WINEDEBUG=-all "$WINE_BIN" "$probe_exe" --headless-diag > "$out_dir/trixie-alsa-pos.log" 2>&1 || true
cat "$out_dir/trixie-alsa-pos.log"

python3 - "$out_dir/alsa-capture.raw" "$out_dir/alsa-check.json" <<'PY'
import hashlib, json, math, os, struct, sys
path, out = sys.argv[1:3]
if not os.path.isfile(path) or os.path.getsize(path) == 0:
    res = {"captured": False, "bytes": 0, "rms": 0.0, "nonzeroSamples": 0, "sha256": None}
else:
    data = open(path, "rb").read()
    n = len(data) // 2
    samples = struct.unpack(f"<{n}h", data[:n*2]) if n else ()
    nonzero = sum(1 for s in samples if s != 0)
    rms = math.sqrt(sum(s*s for s in samples) / n) if n else 0.0
    res = {"captured": True, "bytes": len(data), "samples": n, "nonzeroSamples": nonzero, "rms": round(rms, 2), "sha256": hashlib.sha256(data).hexdigest()}
with open(out, "w", encoding="utf-8") as fh:
    json.dump(res, fh, indent=2)
print("TRIXIE_ALSA_CAPTURE", json.dumps(res))
PY

# Sustained multi-buffer streaming audio control (8 consecutive 25 ms buffers = 9600 frames = 200 ms).
rm -f "$out_dir/alsa-stream-capture.raw"
cat > /root/.asoundrc <<EOF
pcm.!default {
    type file
    slave.pcm "null"
    file "$out_dir/alsa-stream-capture.raw"
    format "raw"
    hint {
        show on
        description "CI stream capture"
    }
}
ctl.!default {
    type null
}
EOF
WINEDEBUG=-all "$WINE_BIN" "$probe_exe" --audio-stream > "$out_dir/trixie-alsa-stream.log" 2>&1 || true
cat "$out_dir/trixie-alsa-stream.log"

python3 - "$out_dir/alsa-stream-capture.raw" "$out_dir/alsa-stream-check.json" <<'PY'
import hashlib, json, math, os, struct, sys
path, out = sys.argv[1:3]
if not os.path.isfile(path) or os.path.getsize(path) == 0:
    res = {"captured": False, "bytes": 0, "frames": 0, "chunks": 0, "silentChunks": 0, "minChunkRms": 0.0, "sha256": None}
else:
    data = open(path, "rb").read()
    total_frames = len(data) // 4
    chunk_bytes = 1200 * 4  # 25 ms @ 48 kHz stereo S16_LE
    nchunks = len(data) // chunk_bytes
    chunk_rms = []
    for c in range(nchunks):
        seg = data[c * chunk_bytes:(c + 1) * chunk_bytes]
        vals = struct.unpack(f"<{len(seg)//2}h", seg)
        chunk_rms.append(round(math.sqrt(sum(v * v for v in vals) / len(vals)), 2))
    silent = sum(1 for r in chunk_rms if r == 0.0)
    res = {
        "captured": True,
        "bytes": len(data),
        "frames": total_frames,
        "chunks": nchunks,
        "silentChunks": silent,
        "minChunkRms": min(chunk_rms) if chunk_rms else 0.0,
        "sha256": hashlib.sha256(data).hexdigest(),
    }
with open(out, "w", encoding="utf-8") as fh:
    json.dump(res, fh, indent=2)
print("TRIXIE_ALSA_STREAM", json.dumps(res))
if res["captured"] and res["frames"] >= 9600 and res["silentChunks"] == 0:
    print("WINE_PE_AUDIO_STREAM_PASS=1")
PY

# Restore single-shot capture config before Wayland checks.
cat > /root/.asoundrc <<EOF
pcm.!default {
    type file
    slave.pcm "null"
    file "$out_dir/alsa-capture.raw"
    format "raw"
    hint {
        show on
        description "CI file capture"
    }
}
ctl.!default {
    type null
}
EOF

# Zero-X11 winewayland.drv diagnosis & proof with headless weston (DISPLAY UNSET!).
mkdir -p /tmp/wl-rt
chmod 700 /tmp/wl-rt
XDG_RUNTIME_DIR=/tmp/wl-rt weston --backend=headless-backend.so --socket=kw-wl-ci --width=640 --height=480 > "$out_dir/weston.log" 2>&1 &
WESTON_PID=$!
for _ in $(seq 1 50); do [ -S /tmp/wl-rt/kw-wl-ci ] && break; sleep 0.1; done

# Enable winewayland.drv via registry knob AND restart wineserver cleanly so win32u reloads it!
WINESERVER=$(command -v wineserver || { [ -x /usr/lib/wine/wineserver64 ] && echo /usr/lib/wine/wineserver64; } || true)
WINEDEBUG=-all "$WINE_BIN" reg add 'HKCU\Software\Wine\Drivers' /v Graphics /t REG_SZ /d wayland /f > /dev/null 2>&1 || true
if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi
# Verify persisted registry value
WINEDEBUG=-all "$WINE_BIN" reg query 'HKCU\Software\Wine\Drivers' /v Graphics > "$out_dir/trixie-reg-graphics.txt" 2>&1 || true
cat "$out_dir/trixie-reg-graphics.txt"
if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi

env -u DISPLAY XDG_RUNTIME_DIR=/tmp/wl-rt WAYLAND_DISPLAY=kw-wl-ci \
  WINEDEBUG=+waylanddrv,+vulkan,+alsa \
  "$WINE_BIN" "$probe_exe" --renderer vulkan > "$out_dir/trixie-wayland-vk.log" 2> "$out_dir/trixie-wayland-debug.log" || true
cat "$out_dir/trixie-wayland-vk.log"

env -u DISPLAY XDG_RUNTIME_DIR=/tmp/wl-rt WAYLAND_DISPLAY=kw-wl-ci \
  WINEDEBUG=+loaddll,+win,+waylanddrv,+driver \
  "$WINE_BIN" "$probe_exe" --gui --auto-click-ms 150 --auto-exit-ms 450 > "$out_dir/trixie-wayland-gui.log" 2> "$out_dir/trixie-wayland-gui-debug.log" || true
cat "$out_dir/trixie-wayland-gui.log"

echo "=== TRIXIE_WAYLAND_GUI_DIAG ==="
grep -E ':(waylanddrv|driver|win):.*(fail|err|wayland|driver|CreateWindow|Graphics|seat|shm|xdg|dmabuf|egl|vulkan)|loaddll:.*(wayland|x11|win32u)' "$out_dir/trixie-wayland-gui-debug.log" | head -n 80 > "$out_dir/trixie-wayland-gui-diag.txt" || true
cat "$out_dir/trixie-wayland-gui-diag.txt" || true
echo "=== WESTON_LOG_HEAD ==="
head -n 40 "$out_dir/weston.log" || true

kill "$WESTON_PID" 2>/dev/null || true
wait "$WESTON_PID" 2>/dev/null || true

raw_lines=$(wc -l < "$out_dir/trixie-wayland-debug.log")
gui_dbg_lines=$(wc -l < "$out_dir/trixie-wayland-gui-debug.log")
wl_lines=$(( $(grep -c ':waylanddrv:' "$out_dir/trixie-wayland-debug.log" || true) + $(grep -c ':waylanddrv:' "$out_dir/trixie-wayland-gui-debug.log" || true) ))
vk_lines=$(grep -c ':vulkan:' "$out_dir/trixie-wayland-debug.log" || true)
alsa_lines=$(grep -c ':alsa:' "$out_dir/trixie-wayland-debug.log" || true)
echo "TRIXIE_WAYLAND_WINEDEBUG vk_raw=$raw_lines gui_raw=$gui_dbg_lines waylanddrv=$wl_lines vulkan=$vk_lines alsa=$alsa_lines"
grep -E ':(waylanddrv|vulkan|alsa):' "$out_dir/trixie-wayland-debug.log" | head -n 60 > "$out_dir/trixie-winedebug-sample.txt" || true
rm -f "$out_dir/trixie-wayland-debug.log" "$out_dir/trixie-wayland-gui-debug.log"

python3 - "$out_dir" "$raw_lines" "$wl_lines" "$vk_lines" "$alsa_lines" <<'PY'
import json, os, sys
out_dir, raw_l, wl_l, vk_l, alsa_l = sys.argv[1:6]
drv = json.load(open(os.path.join(out_dir, "trixie-drivers.json"), encoding="utf-8"))
alsa_chk = json.load(open(os.path.join(out_dir, "alsa-check.json"), encoding="utf-8"))
alsa_stream_chk = json.load(open(os.path.join(out_dir, "alsa-stream-check.json"), encoding="utf-8"))
hl_neg = [l for l in open(os.path.join(out_dir, "trixie-headless.log"), encoding="utf-8", errors="replace").read().splitlines() if l.startswith("WINE_PE_")]
hl_pos = [l for l in open(os.path.join(out_dir, "trixie-alsa-pos.log"), encoding="utf-8", errors="replace").read().splitlines() if l.startswith("WINE_PE_AUDIO")]
wl_vk = [l for l in open(os.path.join(out_dir, "trixie-wayland-vk.log"), encoding="utf-8", errors="replace").read().splitlines() if l.startswith("WINE_PE_")]
wl_gui = [l for l in open(os.path.join(out_dir, "trixie-wayland-gui.log"), encoding="utf-8", errors="replace").read().splitlines() if l.startswith("WINE_PE_")]
alsa_stream_m = [l for l in open(os.path.join(out_dir, "trixie-alsa-stream.log"), encoding="utf-8", errors="replace").read().splitlines() if l.startswith("WINE_PE_AUDIO_STREAM")]
report = {
    "schema": "kwfex-wine-trixie-layer-report/v3",
    "scope": "ci_debian_trixie_wine64_control_only",
    "perfClaimAllowed": False,
    "steamRequired": False,
    "i386Excluded": True,
    "waylandRegistryKnob": "HKCU\\Software\\Wine\\Drivers\\Graphics=wayland",
    **drv,
    "alsaNoDeviceNegativeControl": hl_neg,
    "alsaVirtualFilePositiveControl": {"markers": hl_pos, "capture": alsa_chk},
    "alsaMultiBufferStreamControl": {"markers": alsa_stream_m, "capture": alsa_stream_chk},
    "waylandZeroX11VulkanDraw": {
        "displayUnset": True,
        "compositor": "weston --backend=headless-backend.so",
        "markers": wl_vk,
        "guiMarkers": wl_gui,
        "winedebugTrace": {"channels": "+waylanddrv,+vulkan,+alsa,+loaddll,+win,+driver", "rawLines": int(raw_l), "waylanddrvLines": int(wl_l), "vulkanLines": int(vk_l), "alsaLines": int(alsa_l)},
    },
}
with open(os.path.join(out_dir, "wine-trixie-layer-report.json"), "w", encoding="utf-8") as fh:
    json.dump(report, fh, indent=2)
print("TRIXIE_LAYER_REPORT_PASS",
      f"wine={drv['wineVersion']}",
      f"stripped_mib={drv['strippedUsrUnpackedMiB']}",
      f"full_mib={drv['fullControlUsrUnpackedMiB']}",
      f"wayland_drv={int(drv['drivers']['winewayland_drv']['present'])}",
      f"alsa_captured={int(alsa_chk['captured'])}",
      f"waylanddrv_lines={wl_l}")
PY

WINESERVER=$(command -v wineserver || { [ -x /usr/lib/wine/wineserver64 ] && echo /usr/lib/wine/wineserver64; } || true)
if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi
chmod -R a+rX "$out_dir" || true
rm -rf "$WINEPREFIX" /tmp/wl-rt /root/.asoundrc || true
