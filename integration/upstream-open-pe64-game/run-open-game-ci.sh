#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Runs inside debian:trixie-slim (amd64) with ZERO X11 (DISPLAY unset, winewayland.drv,
# weston --backend=headless-backend.so) + ALSA type file PCM capture across 3 modes:
#   1) gdi_scripted        (--renderer gdi --scripted-play --frames 36)
#   2) opengl_scripted     (--renderer opengl --scripted-play --frames 36, glReadPixels readback)
#   3) gdi_interactive_ext (--renderer gdi --interactive --max-frames 300 driven by input_driver.exe)
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
game_exe=${1:?path to open_pe64_arcade.exe}
driver_exe=${2:?path to input_driver.exe}
out_dir=${3:?output dir}
mkdir -p "$out_dir"
trap 'chmod -R a+rX "$out_dir" || true' EXIT

apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  wine64 libasound2t64 libwayland-client0 libwayland-egl1 libxkbcommon0 libxkbregistry0 \
  libx11-6 libxext6 libegl1 libgl1 libgl1-mesa-dri weston python3 ca-certificates > /dev/null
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
        description "CI arcade SFX capture"
    }
}
ctl.!default {
    type null
}
EOF
}

WINEDEBUG=-all "$WINE_BIN" wineboot --init > /dev/null 2>&1 || true
WINEDEBUG=-all "$WINE_BIN" reg add 'HKCU\Software\Wine\Drivers' /v Graphics /t REG_SZ /d wayland /f > /dev/null 2>&1 || true
if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi

XDG_RUNTIME_DIR=/tmp/wl-rt weston --backend=headless-backend.so --socket=kw-game-wl --width=640 --height=480 > "$out_dir/weston.log" 2>&1 &
WESTON_PID=$!
for _ in $(seq 1 50); do [ -S /tmp/wl-rt/kw-game-wl ] && break; sleep 0.1; done

run_scripted_mode() {
  local label=$1
  local renderer=$2
  local log="$out_dir/game-${label}.log"
  local dbg="$out_dir/game-${label}-debug.log"
  local raw="$out_dir/sfx-${label}.raw"
  write_asoundrc "$raw"
  if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi
  echo "=== MODE: $label (renderer=$renderer) ==="
  set +e
  env -u DISPLAY XDG_RUNTIME_DIR=/tmp/wl-rt WAYLAND_DISPLAY=kw-game-wl \
    WINEDEBUG=+waylanddrv \
    "$WINE_BIN" "$game_exe" --renderer "$renderer" --scripted-play --frames 36 > "$log" 2> "$dbg"
  local rc=$?
  set -e
  echo "$rc" > "$out_dir/rc-${label}.txt"
  cat "$log" || true
  local wl_lines
  wl_lines=$(grep -c ':waylanddrv:' "$dbg" || true)
  rm -f "$dbg"
  echo "$wl_lines" > "$out_dir/wl-${label}.txt"
  echo "MODE_${label}_RC=$rc WAYLANDDRV_LINES=$wl_lines"
}

run_scripted_mode "gdi-scripted" "gdi"
run_scripted_mode "opengl-scripted" "opengl"

# Mode 3: Real external Win32 input from separate input_driver.exe process.
label="gdi-interactive"
log="$out_dir/game-${label}.log"
dbg="$out_dir/game-${label}-debug.log"
drv_log="$out_dir/input-driver.log"
raw="$out_dir/sfx-${label}.raw"
write_asoundrc "$raw"
if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi
echo "=== MODE: $label (external input_driver.exe) ==="
set +e
env -u DISPLAY XDG_RUNTIME_DIR=/tmp/wl-rt WAYLAND_DISPLAY=kw-game-wl \
  WINEDEBUG=+waylanddrv \
  "$WINE_BIN" "$game_exe" --renderer gdi --interactive --max-frames 300 > "$log" 2> "$dbg" &
GAME_PID=$!
env -u DISPLAY XDG_RUNTIME_DIR=/tmp/wl-rt WAYLAND_DISPLAY=kw-game-wl \
  WINEDEBUG=-all \
  "$WINE_BIN" "$driver_exe" > "$drv_log" 2>&1
DRV_RC=$?
wait "$GAME_PID"
GAME_RC=$?
set -e
echo "$GAME_RC" > "$out_dir/rc-${label}.txt"
echo "$DRV_RC" > "$out_dir/rc-input-driver.txt"
cat "$drv_log" || true
cat "$log" || true
wl_lines=$(grep -c ':waylanddrv:' "$dbg" || true)
rm -f "$dbg"
echo "$wl_lines" > "$out_dir/wl-${label}.txt"
echo "MODE_${label}_RC=$GAME_RC DRV_RC=$DRV_RC WAYLANDDRV_LINES=$wl_lines"

kill "$WESTON_PID" 2>/dev/null || true
wait "$WESTON_PID" 2>/dev/null || true
if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi

python3 - "$out_dir" "$WINE_VER" <<'PY'
import hashlib, json, math, os, struct, sys

out_dir, wine_ver = sys.argv[1], sys.argv[2]

def parse_markers(path):
    markers = {}
    for line in open(path, encoding="utf-8", errors="replace").read().splitlines():
        if line.startswith(("OPEN_GAME_", "INPUT_DRIVER_")):
            parts = line.split()
            kv = {}
            for tok in parts[1:]:
                if "=" in tok:
                    k, v = tok.split("=", 1)
                    kv[k] = v
            markers[parts[0]] = kv
    return markers

def capture_stats(path):
    data = open(path, "rb").read()
    n = len(data) // 2
    samples = struct.unpack(f"<{n}h", data[:n * 2]) if n else ()
    nonzero = sum(1 for s in samples if s != 0)
    rms = round(math.sqrt(sum(s * s for s in samples) / n), 2) if n else 0.0
    sha = hashlib.sha256(data).hexdigest()
    return {"bytes": len(data), "samples": n, "nonzeroSamples": nonzero, "rms": rms, "sha256": sha}

modes = {}
for label, expected_renderer, expected_readback, is_interactive in [
    ("gdi-scripted", "gdi_dib", "dib", False),
    ("opengl-scripted", "opengl", "glReadPixels", False),
    ("gdi-interactive", "gdi_dib", "dib", True),
]:
    rc = int(open(os.path.join(out_dir, f"rc-{label}.txt")).read().strip())
    wl_lines = int(open(os.path.join(out_dir, f"wl-{label}.txt")).read().strip())
    markers = parse_markers(os.path.join(out_dir, f"game-{label}.log"))
    sfx = capture_stats(os.path.join(out_dir, f"sfx-{label}.raw"))
    modes[label] = {"rc": rc, "waylanddrvLines": wl_lines, "markers": markers, "sfxCapture": sfx}

    assert rc == 0, (label, rc, markers)
    assert wl_lines > 0, (label, wl_lines)
    init = markers["OPEN_GAME_INIT"]
    fs = markers["OPEN_GAME_FRAME_STATS"]
    inp = markers["OPEN_GAME_INPUT"]
    aud = markers["OPEN_GAME_AUDIO"]
    ex = markers["OPEN_GAME_EXIT"]
    assert init["renderer"] == expected_renderer, (label, init)
    assert fs["readback"] == expected_readback, (label, fs)
    assert int(fs["distinct_frame_hashes"]) >= 5, (label, fs)
    assert fs["non_blank"] == "1", (label, fs)
    assert inp["paddle_moved"] == "1", (label, inp)
    assert int(inp["bricks_hit"]) >= 1 and int(inp["score_delta"]) >= 10, (label, inp)
    assert aud["winmm"] == "1", (label, aud)
    assert int(aud["sfx_played"]) >= 1, (label, aud)
    assert int(aud["accepted_frames"]) == int(aud["completed_frames"]), (label, aud)
    assert aud["timed_out"] == "0" and aud["unprepare_err"] == "0" and aud["close_err"] == "0" and aud["queued_leak"] == "0", (label, aud)
    assert ex["status"] == "0", (label, ex)
    assert sfx["bytes"] > 0 and sfx["nonzeroSamples"] > 0 and sfx["rms"] > 0.0, (label, sfx)
    if is_interactive:
        assert int(inp["key_events"]) >= 2, (label, inp)
        assert int(inp["mouse_events"]) >= 1, (label, inp)
        assert int(inp["click_events"]) >= 1, (label, inp)
        assert inp["escaped"] == "1", (label, inp)

drv_rc = int(open(os.path.join(out_dir, "rc-input-driver.txt")).read().strip())
drv_markers = parse_markers(os.path.join(out_dir, "input-driver.log"))
drv = drv_markers["INPUT_DRIVER_DONE"]
assert drv_rc == 0 and drv["status"] == "0", (drv_rc, drv)
assert drv["sent_mouse"] == "1" and drv["sent_click"] == "1" and int(drv["sent_keys"]) >= 2, drv
assert drv["saw_score"] == "1" and drv["sent_escape"] == "1" and drv["closed"] == "1", drv

report = {
    "schema": "kwfex-open-pe64-game-report/v2",
    "scope": "ci_debian_trixie_wine64_zero_x11_control_only",
    "perfClaimAllowed": False,
    "wineVersion": wine_ver,
    "displayUnset": True,
    "modes": modes,
    "inputDriver": {"rc": drv_rc, "markers": drv_markers},
}
with open(os.path.join(out_dir, "open-game-report.json"), "w", encoding="utf-8") as fh:
    json.dump(report, fh, indent=2)
print("OPEN_GAME_CI_PASS_V2", json.dumps({k: {"wl": v["waylanddrvLines"], "sfxRms": v["sfxCapture"]["rms"], "hashes": v["markers"]["OPEN_GAME_FRAME_STATS"]["distinct_frame_hashes"]} for k, v in modes.items()}))
PY

rm -rf "$WINEPREFIX" /tmp/wl-rt /root/.asoundrc || true
