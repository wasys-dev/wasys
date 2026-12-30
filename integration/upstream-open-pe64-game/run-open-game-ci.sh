#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Runs inside debian:trixie-slim (amd64) with ZERO X11 (DISPLAY unset, winewayland.drv,
# weston --backend=headless-backend.so) + ALSA type file PCM capture.
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
game_exe=${1:?path to open_pe64_arcade.exe}
out_dir=${2:?output dir}
mkdir -p "$out_dir"

apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  wine64 libasound2t64 libwayland-client0 libwayland-egl1 libxkbcommon0 libxkbregistry0 \
  libx11-6 libxext6 libgl1 libgl1-mesa-dri weston python3 ca-certificates > /dev/null
rm -rf /var/lib/apt/lists/*

WINE_BIN=$(command -v wine64 || command -v wine || { [ -x /usr/lib/wine/wine64 ] && echo /usr/lib/wine/wine64; } || true)
WINESERVER=$(command -v wineserver || { [ -x /usr/lib/wine/wineserver64 ] && echo /usr/lib/wine/wineserver64; } || true)
[ -n "$WINE_BIN" ] || { echo "ERROR: wine64 not found" >&2; exit 1; }
WINE_VER=$("$WINE_BIN" --version)
echo "GAME_CI_WINE_VER=$WINE_VER"

export WINEARCH=win64
export WINEPREFIX=/tmp/game-wineprefix
export WINEDLLOVERRIDES="mscoree,mshtml="
rm -rf "$WINEPREFIX" /tmp/wl-rt
mkdir -p "$WINEPREFIX" /tmp/wl-rt
chmod 700 /tmp/wl-rt

rm -f "$out_dir/sfx-capture.raw"
cat > /root/.asoundrc <<EOF
pcm.!default {
    type file
    slave.pcm "null"
    file "$out_dir/sfx-capture.raw"
    format "raw"
    hint {
        show on
        description "CI arcade SFX capture"
    }
}
ctl.!default {
    type null
}
EOF

trap 'chmod -R a+rX "$out_dir" || true' EXIT

WINEDEBUG=-all "$WINE_BIN" wineboot --init > /dev/null 2>&1 || true
WINEDEBUG=-all "$WINE_BIN" reg add 'HKCU\Software\Wine\Drivers' /v Graphics /t REG_SZ /d wayland /f > /dev/null 2>&1 || true
if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi

XDG_RUNTIME_DIR=/tmp/wl-rt weston --backend=headless-backend.so --socket=kw-game-wl --width=640 --height=480 > "$out_dir/weston.log" 2>&1 &
WESTON_PID=$!
for _ in $(seq 1 50); do [ -S /tmp/wl-rt/kw-game-wl ] && break; sleep 0.1; done

set +e
env -u DISPLAY XDG_RUNTIME_DIR=/tmp/wl-rt WAYLAND_DISPLAY=kw-game-wl \
  WINEDEBUG=+waylanddrv \
  "$WINE_BIN" "$game_exe" --scripted-play --frames 36 > "$out_dir/game-wayland.log" 2> "$out_dir/game-wayland-debug.log"
rc=$?
set -e
cat "$out_dir/game-wayland.log" || true

kill "$WESTON_PID" 2>/dev/null || true
wait "$WESTON_PID" 2>/dev/null || true
if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi

wl_lines=$(grep -c ':waylanddrv:' "$out_dir/game-wayland-debug.log" || true)
rm -f "$out_dir/game-wayland-debug.log"
echo "GAME_WAYLANDDRV_LINES=$wl_lines"

python3 - "$out_dir" "$rc" "$WINE_VER" "$wl_lines" <<'PY'
import hashlib, json, math, os, struct, sys

out_dir, rc, wine_ver, wl_lines = sys.argv[1], int(sys.argv[2]), sys.argv[3], int(sys.argv[4])
assert rc == 0, f"game exited {rc}"
lines = open(os.path.join(out_dir, "game-wayland.log"), encoding="utf-8", errors="replace").read().splitlines()
markers = {}
for line in lines:
    if line.startswith("OPEN_GAME_"):
        parts = line.split()
        kv = {}
        for tok in parts[1:]:
            if "=" in tok:
                k, v = tok.split("=", 1)
                kv[k] = v
        markers[parts[0]] = kv

fs = markers["OPEN_GAME_FRAME_STATS"]
inp = markers["OPEN_GAME_INPUT"]
aud = markers["OPEN_GAME_AUDIO"]
ex = markers["OPEN_GAME_EXIT"]

assert int(fs["distinct_frame_hashes"]) >= 5, fs
assert fs["non_blank"] == "1", fs
assert inp["paddle_moved"] == "1", inp
assert int(inp["score_delta"]) >= 10, inp
assert int(aud["sfx_played"]) >= 1, aud
assert int(aud["accepted_frames"]) == int(aud["completed_frames"]), aud
assert aud["timed_out"] == "0" and aud["unprepare_err"] == "0" and aud["close_err"] == "0" and aud["queued_leak"] == "0", aud
assert ex["status"] == "0", ex
assert wl_lines > 0, f"expected winewayland.drv activity, got {wl_lines}"

sfx_path = os.path.join(out_dir, "sfx-capture.raw")
data = open(sfx_path, "rb").read()
n = len(data) // 2
samples = struct.unpack(f"<{n}h", data[:n*2])
nonzero = sum(1 for s in samples if s != 0)
rms = round(math.sqrt(sum(s * s for s in samples) / n), 2) if n else 0.0
sha = hashlib.sha256(data).hexdigest()
assert len(data) > 0 and nonzero > 0 and rms > 0.0, (len(data), nonzero, rms)

report = {
    "schema": "kwfex-open-pe64-game-report/v1",
    "scope": "ci_debian_trixie_wine64_zero_x11_control_only",
    "perfClaimAllowed": False,
    "wineVersion": wine_ver,
    "displayUnset": True,
    "waylanddrvLines": wl_lines,
    "markers": markers,
    "sfxCapture": {"bytes": len(data), "samples": n, "nonzeroSamples": nonzero, "rms": rms, "sha256": sha},
}
with open(os.path.join(out_dir, "open-game-report.json"), "w", encoding="utf-8") as fh:
    json.dump(report, fh, indent=2)
print("OPEN_GAME_CI_PASS", json.dumps(report["sfxCapture"]))
PY

chmod -R a+rX "$out_dir" || true
rm -rf "$WINEPREFIX" /tmp/wl-rt /root/.asoundrc || true
