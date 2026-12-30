#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Runs inside debian:trixie-slim (amd64) with ZERO X11 (DISPLAY unset, winewayland.drv,
# weston --backend=headless-backend.so) + ALSA type file PCM capture on the REAL open-source
# 3D game FTEQW (GPL-2.0) + LibreQuake v0.09-beta lite (BSD-3-Clause).
# Wave 24:
#   1) gl_level:    vid_renderer gl -> map lq_e0m1 -> frame_a -> +forward/+right/+attack -> frame_b -> non-zero SFX -> timerefresh -> quit
#   2) vk_level:    vid_renderer vk (Mesa lavapipe via winevulkan) -> same deterministic in-level scene + SFX -> quit
#   3) gl_timedemo: vid_renderer gl -> timedemo demo1 (alias f_demoend quits cleanly)
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
game_dir=${1:?directory containing fteqw64.exe and id1/}
out_dir=${2:?output dir}
mkdir -p "$out_dir"
trap 'chmod -R a+rX "$out_dir" || true' EXIT

apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  wine64 libasound2t64 libwayland-client0 libwayland-egl1 libxkbcommon0 libxkbregistry0 \
  libx11-6 libxext6 libegl1 libgl1 libgl1-mesa-dri libvulkan1 mesa-vulkan-drivers \
  weston python3 ca-certificates file binutils > /dev/null
rm -rf /var/lib/apt/lists/*

WINE_BIN=$(command -v wine64 || command -v wine || { [ -x /usr/lib/wine/wine64 ] && echo /usr/lib/wine/wine64; } || true)
WINESERVER=$(command -v wineserver || { [ -x /usr/lib/wine/wineserver64 ] && echo /usr/lib/wine/wineserver64; } || true)
[ -n "$WINE_BIN" ] || { echo "ERROR: wine64 not found" >&2; exit 1; }
WINE_VER=$("$WINE_BIN" --version)
echo "FTEQW_CI_WINE_VER=$WINE_VER"

FTE_EXE="$game_dir/fteqw64.exe"
[ -f "$FTE_EXE" ] || { echo "ERROR: missing $FTE_EXE" >&2; exit 1; }

file "$FTE_EXE" > "$out_dir/pe-metadata.txt"
sha256sum "$FTE_EXE" > "$out_dir/SHA256SUMS"
objdump -p "$FTE_EXE" | awk '/DLL Name:/{print $3}' | sort -u > "$out_dir/fteqw64-dll-imports.txt"

python3 - "$game_dir" "$out_dir/librequake-pak-inventory.json" <<'PY'
import glob, json, os, struct, sys

game_dir, out_json = sys.argv[1], sys.argv[2]
paks = sorted(glob.glob(os.path.join(game_dir, "**", "*.pak"), recursive=True))
maps, demos, pak_info = [], [], []
for p in paks:
    sz = os.path.getsize(p)
    entries = 0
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
                entries += 1
    pak_info.append({"path": os.path.relpath(p, game_dir), "bytes": sz, "entries": entries})

total_bytes = sum(os.path.getsize(os.path.join(dp, fn)) for dp, _, fns in os.walk(game_dir) for fn in fns)
inv = {
    "paks": pak_info,
    "maps": sorted(set(maps)),
    "demos": sorted(set(demos)),
    "totalUnpackedBytes": total_bytes,
    "totalUnpackedMiB": round(total_bytes / (1024 * 1024), 2),
}
with open(out_json, "w", encoding="utf-8") as fh:
    json.dump(inv, fh, indent=2)
PY

BASE_DIR=$(python3 -c "import glob, os; ps=sorted(glob.glob('$game_dir/**/pak0.pak', recursive=True)); print(os.path.dirname(os.path.dirname(ps[0])) if ps else '$game_dir')")
ID1_DIR="$BASE_DIR/id1"
[ -d "$ID1_DIR" ] || { echo "ERROR: id1 dir not found under $game_dir" >&2; exit 1; }
TARGET_MAP=$(python3 -c "import json; ms=json.load(open('$out_dir/librequake-pak-inventory.json'))['maps']; print('lq_e0m1' if 'lq_e0m1' in ms else ('start' if 'start' in ms else ms[0]))")
TARGET_DEM=$(python3 -c "import json; ds=json.load(open('$out_dir/librequake-pak-inventory.json'))['demos']; print('demo1' if 'demo1' in ds else (ds[0] if ds else ''))")
echo "BASE_DIR=$BASE_DIR TARGET_MAP=$TARGET_MAP TARGET_DEM=$TARGET_DEM"

export WINEARCH=win64
export WINEPREFIX=/tmp/fteqw-wineprefix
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
        description "CI FTEQW audio capture"
    }
}
ctl.!default {
    type null
}
EOF
}

WINEDEBUG=-all "$WINE_BIN" wineboot --init > /dev/null 2>&1 || true
WINEDEBUG=-all "$WINE_BIN" reg add 'HKCU\Software\Wine\Drivers' /v Graphics /t REG_SZ /d wayland /f > /dev/null 2>&1 || true
if [ -n "$WINESERVER" ]; then WINEPREFIX="$WINEPREFIX" "$WINESERVER" -k || true; WINEPREFIX="$WINEPREFIX" "$WINESERVER" -w || true; fi

XDG_RUNTIME_DIR=/tmp/wl-rt weston --backend=headless-backend.so --socket=kw-fteqw-wl --width=640 --height=480 > "$out_dir/weston.log" 2>&1 &
WESTON_PID=$!
for _ in $(seq 1 50); do [ -S /tmp/wl-rt/kw-fteqw-wl ] && break; sleep 0.1; done

WAIT_10="wait; wait; wait; wait; wait; wait; wait; wait; wait; wait"

run_level_mode() {
  local label=$1
  local renderer=$2
  local raw="$out_dir/sfx-${label}.raw"
  local cfg="$ID1_DIR/ci_${label}.cfg"
  local dbg="$out_dir/fteqw-${label}-debug.log"
  local stdout_log="$out_dir/fteqw-${label}-stdout.log"

  # Clear previous screenshots/dumps in game dir.
  find "$BASE_DIR" -maxdepth 4 -type f \( -iname 'level_frame*.png' -o -iname 'ci_level_console.log' -o -iname 'ci_fteqw.log' \) -delete 2>/dev/null || true
  write_asoundrc "$raw"
  if [ -n "$WINESERVER" ]; then WINEPREFIX="$WINEPREFIX" "$WINESERVER" -k || true; WINEPREFIX="$WINEPREFIX" "$WINESERVER" -w || true; fi

  # Use explicit chained `wait` aliases so FTEQW executes frames strictly in-level after `map`.
  cat > "$cfg" <<EOF
vid_renderer $renderer
vid_fullscreen 0
vid_width 320
vid_height 240
s_nosound 0
s_khz 48
s_volume 1.0
volume 1.0
alias ci_w10 "$WAIT_10"
alias ci_done "screenshot level_frame_b; timerefresh; status; condump ci_level_console.log; quit"
alias ci_act "screenshot level_frame_a; impulse 2; +forward; +right; +attack; ci_w10; ci_w10; ci_w10; -attack; -right; -forward; ci_w10; ci_done"
alias ci_boot "ci_w10; ci_w10; ci_w10; ci_w10; ci_w10; ci_w10; ci_w10; ci_w10; ci_w10; ci_w10; ci_w10; ci_w10; ci_act"
map $TARGET_MAP
ci_boot
EOF

  echo "=== MODE: $label (vid_renderer=$renderer, map=$TARGET_MAP) ==="
  set +e
  env -u DISPLAY XDG_RUNTIME_DIR=/tmp/wl-rt WAYLAND_DISPLAY=kw-fteqw-wl \
    LIBGL_ALWAYS_SOFTWARE=1 \
    WINEDEBUG=+waylanddrv \
    timeout -k 5 90 "$WINE_BIN" "$FTE_EXE" \
      -basedir "Z:${BASE_DIR}" -window -width 320 -height 240 -nosplash \
      +set vid_renderer "$renderer" +set s_nosound 0 +set volume 1.0 +set s_volume 1.0 \
      +set con_logname "ci_fteqw.log" \
      +exec "ci_${label}.cfg" \
      > "$stdout_log" 2> "$dbg"
  rc=$?
  set -e

  if [ -n "$WINESERVER" ]; then WINEPREFIX="$WINEPREFIX" "$WINESERVER" -k || true; WINEPREFIX="$WINEPREFIX" "$WINESERVER" -w || true; fi
  wl_lines=$(grep -c ':waylanddrv:' "$dbg" || true)
  rm -f "$dbg"
  echo "$rc" > "$out_dir/rc-${label}.txt"
  echo "$wl_lines" > "$out_dir/wl-${label}.txt"

  for sn in level_frame_a.png level_frame_b.png; do
    found=$(find "$BASE_DIR" -maxdepth 4 -type f -iname "$sn" | head -n 1 || true)
    if [ -n "$found" ]; then cp "$found" "$out_dir/${label}_${sn}"; fi
  done
  con_found=$(find "$BASE_DIR" -maxdepth 4 -type f -iname 'ci_level_console.log' | head -n 1 || true)
  [ -n "$con_found" ] && cp "$con_found" "$out_dir/${label}_console.log" || true
  log_found=$(find "$BASE_DIR" -maxdepth 4 -type f -iname 'ci_fteqw.log' | head -n 1 || true)
  [ -n "$log_found" ] && cp "$log_found" "$out_dir/${label}_qconsole.log" || true
  echo "MODE_${label}_RC=$rc WAYLANDDRV_LINES=$wl_lines"
  [ -f "$out_dir/${label}_console.log" ] && tail -n 30 "$out_dir/${label}_console.log" || true
}

run_level_mode "gl_level" "gl"
run_level_mode "vk_level" "vk"

# Mode 3: timedemo demo1 under GL (clean exit via f_demoend alias or bounded timeout).
label="gl_timedemo"
find "$BASE_DIR" -maxdepth 4 -type f -iname 'ci_td_console.log' -delete 2>/dev/null || true
write_asoundrc "$out_dir/sfx-${label}.raw"
if [ -n "$WINESERVER" ]; then WINEPREFIX="$WINEPREFIX" "$WINESERVER" -k || true; WINEPREFIX="$WINEPREFIX" "$WINESERVER" -w || true; fi
cat > "$ID1_DIR/ci_${label}.cfg" <<EOF
vid_renderer gl
vid_fullscreen 0
vid_width 320
vid_height 240
s_nosound 0
volume 0.5
alias f_demoend "condump ci_td_console.log; quit"
timedemo $TARGET_DEM
EOF
echo "=== MODE: $label (timedemo $TARGET_DEM) ==="
set +e
env -u DISPLAY XDG_RUNTIME_DIR=/tmp/wl-rt WAYLAND_DISPLAY=kw-fteqw-wl \
  LIBGL_ALWAYS_SOFTWARE=1 \
  WINEDEBUG=+waylanddrv \
  timeout -k 5 60 "$WINE_BIN" "$FTE_EXE" \
    -basedir "Z:${BASE_DIR}" -window -width 320 -height 240 -nosplash \
    +set vid_renderer gl +set s_nosound 0 +set con_logname "ci_td_qcon.log" \
    +exec "ci_${label}.cfg" \
    > "$out_dir/fteqw-${label}-stdout.log" 2> "$out_dir/fteqw-${label}-debug.log"
td_rc=$?
set -e
if [ -n "$WINESERVER" ]; then WINEPREFIX="$WINEPREFIX" "$WINESERVER" -k || true; WINEPREFIX="$WINEPREFIX" "$WINESERVER" -w || true; fi
td_wl=$(grep -c ':waylanddrv:' "$out_dir/fteqw-${label}-debug.log" || true)
rm -f "$out_dir/fteqw-${label}-debug.log"
echo "$td_rc" > "$out_dir/rc-${label}.txt"
echo "$td_wl" > "$out_dir/wl-${label}.txt"
td_con=$(find "$BASE_DIR" -maxdepth 4 -type f -iname 'ci_td_console.log' | head -n 1 || true)
[ -n "$td_con" ] && cp "$td_con" "$out_dir/${label}_console.log" || true
td_qcon=$(find "$BASE_DIR" -maxdepth 4 -type f -iname 'ci_td_qcon.log' | head -n 1 || true)
[ -n "$td_qcon" ] && cp "$td_qcon" "$out_dir/${label}_qconsole.log" || true
echo "MODE_${label}_RC=$td_rc WAYLANDDRV_LINES=$td_wl"
[ -f "$out_dir/${label}_console.log" ] && tail -n 25 "$out_dir/${label}_console.log" || true

kill "$WESTON_PID" 2>/dev/null || true
wait "$WESTON_PID" 2>/dev/null || true
if [ -n "$WINESERVER" ]; then WINEPREFIX="$WINEPREFIX" "$WINESERVER" -k || true; WINEPREFIX="$WINEPREFIX" "$WINESERVER" -w || true; fi

python3 - "$out_dir" "$WINE_VER" "$TARGET_MAP" "$TARGET_DEM" <<'PY'
import hashlib, json, math, os, re, struct, sys, zlib

out_dir, wine_ver, target_map, target_dem = sys.argv[1:5]

def decode_png_rgb(path):
    """Minimal stdlib PNG decoder returning (w, h, bytes RGB) for 8-bit RGB/RGBA."""
    data = open(path, "rb").read()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not png")
    pos = 8
    idat = bytearray()
    w = h = bd = ct = 0
    while pos < len(data):
        ln = struct.unpack_from(">I", data, pos)[0]
        typ = data[pos+4:pos+8]
        chunk = data[pos+8:pos+8+ln]
        pos += 12 + ln
        if typ == b"IHDR":
            w, h, bd, ct = struct.unpack(">IIBB", chunk[:10])
        elif typ == b"IDAT":
            idat.extend(chunk)
        elif typ == b"IEND":
            break
    if bd != 8 or ct not in (2, 6):
        raise ValueError(f"unsupported png bd={bd} ct={ct}")
    bpp = 3 if ct == 2 else 4
    stride = w * bpp
    raw = zlib.decompress(bytes(idat))
    out = bytearray(h * stride)
    def paeth(a, b, c):
        p = a + b - c
        pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
        return a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
    i = 0
    for y in range(h):
        flt = raw[i]; i += 1
        row_off = y * stride
        prev_off = (y - 1) * stride
        for x in range(stride):
            v = raw[i]; i += 1
            a = out[row_off + x - bpp] if x >= bpp else 0
            b = out[prev_off + x] if y > 0 else 0
            c = out[prev_off + x - bpp] if (y > 0 and x >= bpp) else 0
            if flt == 0: val = v
            elif flt == 1: val = (v + a) & 0xff
            elif flt == 2: val = (v + b) & 0xff
            elif flt == 3: val = (v + ((a + b) >> 1)) & 0xff
            elif flt == 4: val = (v + paeth(a, b, c)) & 0xff
            else: raise ValueError(f"bad filter {flt}")
            out[row_off + x] = val
    if bpp == 3:
        return w, h, bytes(out)
    rgb = bytearray(w * h * 3)
    for k in range(w * h):
        rgb[k*3:k*3+3] = out[k*4:k*4+3]
    return w, h, bytes(rgb)

def frame_stats(path):
    raw = open(path, "rb").read()
    sha = hashlib.sha256(raw).hexdigest()
    w, h, rgb = decode_png_rgb(path)
    npix = w * h
    luma_sum = 0.0
    luma_sq = 0.0
    sample_cols = set()
    for p in range(0, npix, max(1, npix // 2000)):
        r, g, b = rgb[p*3], rgb[p*3+1], rgb[p*3+2]
        sample_cols.add((r >> 2, g >> 2, b >> 2))
    for p in range(npix):
        y = 0.299 * rgb[p*3] + 0.587 * rgb[p*3+1] + 0.114 * rgb[p*3+2]
        luma_sum += y
        luma_sq += y * y
    mean = luma_sum / npix
    var = max(0.0, luma_sq / npix - mean * mean)
    return {
        "file": os.path.basename(path),
        "bytes": len(raw),
        "sha256": sha,
        "width": w,
        "height": h,
        "meanLuma": round(mean, 2),
        "stddevLuma": round(math.sqrt(var), 2),
        "distinctSampleColors": len(sample_cols),
    }, (w, h, rgb)

def compare_rgb(a, b):
    wa, ha, ra = a
    wb, hb, rb = b
    if (wa, ha) != (wb, hb):
        return {"sizeMatch": False, "pctPixelsChanged": 100.0, "meanAbsRgbDelta": 255.0}
    npix = wa * ha
    changed = 0
    delta_sum = 0
    for p in range(npix):
        dr = abs(ra[p*3] - rb[p*3])
        dg = abs(ra[p*3+1] - rb[p*3+1])
        db = abs(ra[p*3+2] - rb[p*3+2])
        if dr + dg + db > 12:
            changed += 1
        delta_sum += (dr + dg + db)
    return {
        "sizeMatch": True,
        "pctPixelsChanged": round((changed * 100.0) / npix, 2),
        "meanAbsRgbDelta": round(delta_sum / (npix * 3.0), 2),
    }

def sfx_stats(path):
    if not os.path.exists(path):
        return None
    data = open(path, "rb").read()
    n = len(data) // 2
    samples = struct.unpack(f"<{n}h", data[:n * 2]) if n else ()
    nonzero = sum(1 for s in samples if s != 0)
    rms = round(math.sqrt(sum(s * s for s in samples) / n), 2) if n else 0.0
    return {"bytes": len(data), "samples": n, "nonzeroSamples": nonzero, "rms": rms, "sha256": hashlib.sha256(data).hexdigest()}

inv = json.load(open(os.path.join(out_dir, "librequake-pak-inventory.json")))
imports = [l.strip() for l in open(os.path.join(out_dir, "fteqw64-dll-imports.txt")) if l.strip()]
exe_sha = open(os.path.join(out_dir, "SHA256SUMS")).read().split()[0]

modes = {}
for label in ("gl_level", "vk_level"):
    rc = int(open(os.path.join(out_dir, f"rc-{label}.txt")).read().strip())
    wl = int(open(os.path.join(out_dir, f"wl-{label}.txt")).read().strip())
    con = ""
    for suffix in ("_console.log", "_qconsole.log"):
        p = os.path.join(out_dir, f"{label}{suffix}")
        if os.path.exists(p):
            con += "\n" + open(p, encoding="utf-8", errors="replace").read()
    fa_p = os.path.join(out_dir, f"{label}_level_frame_a.png")
    fb_p = os.path.join(out_dir, f"{label}_level_frame_b.png")
    fa_info = fb_info = delta = None
    if os.path.exists(fa_p) and os.path.exists(fb_p):
        fa_info, rgb_a = frame_stats(fa_p)
        fb_info, rgb_b = frame_stats(fb_p)
        delta = compare_rgb(rgb_a, rgb_b)
    sfx = sfx_stats(os.path.join(out_dir, f"sfx-{label}.raw"))
    tr = re.findall(r"([0-9]+\.[0-9]+\s+seconds\s*\([0-9]+\.[0-9]+\s+fps\))", con, flags=re.I)
    gl_r = re.findall(r"(?:GL_RENDERER|Vulkan Device \(GPU0\)|Vulkan Driver Name|Vulkan Driver Info|Selected device|Adapter):\s*(.+)", con, flags=re.I)
    gl_v = re.findall(r"GL_VERSION:\s*(.+)", con)
    vk_init = ("Vulkan renderer initialized" in con)
    snd = re.findall(r"(?:Sound|ALSA|DSound|DirectSound|WASAPI|winmm)[^\n]{0,80}", con, flags=re.I)
    modes[label] = {
        "rc": rc,
        "waylanddrvLines": wl,
        "frameA": fa_info,
        "frameB": fb_info,
        "frameDelta": delta,
        "sfxCapture": sfx,
        "timerefresh": tr[:3],
        "rendererLines": gl_r[:4],
        "vkInitialized": vk_init,
        "glVersion": gl_v[:2],
        "audioLines": snd[:6],
    }

# timedemo
td_rc = int(open(os.path.join(out_dir, "rc-gl_timedemo.txt")).read().strip())
td_wl = int(open(os.path.join(out_dir, "wl-gl_timedemo.txt")).read().strip())
td_con = ""
for suffix in ("_console.log", "_qconsole.log"):
    p = os.path.join(out_dir, f"gl_timedemo{suffix}")
    if os.path.exists(p):
        td_con += "\n" + open(p, encoding="utf-8", errors="replace").read()
td_line = re.findall(r"([0-9]+\s+frames\s+[0-9.]+\s+seconds\s+[0-9.]+\s+fps[^\n]*)", td_con, flags=re.I)
td_sfx = sfx_stats(os.path.join(out_dir, "sfx-gl_timedemo.raw"))
modes["gl_timedemo"] = {
    "rc": td_rc,
    "waylanddrvLines": td_wl,
    "timedemoLines": td_line[:3],
    "sfxCapture": td_sfx,
}

manifest = {
    "schema": "kwfex-abi10-open-game-report/v2",
    "unkernelPin": "242405bba3ba617b63044c03e6d7d8ce53bf82f1",
    "abi": 10,
    "scope": "ci_host_wine64_control_only",
    "perfClaimAllowed": False,
    "wineVersion": wine_ver,
    "displayUnset": True,
    "game": {
        "name": "FTEQW + LibreQuake",
        "engine": "FTEQW 2025-09-27 (c781d13, GPL-2.0-or-later)",
        "assets": "LibreQuake v0.09-beta (lite minus music/branding, BSD-3-Clause)",
        "targetMap": target_map,
        "targetDemo": target_dem,
        "exeSha256": exe_sha,
        "inventory": inv,
        "dllImportsX64": imports,
    },
    "browserRunnerCommands": {
        "gl": f"kw-wine <flavour> fteqw64.exe -basedir . -window -width 640 -height 480 +set vid_renderer gl +map {target_map}",
        "vk": f"kw-wine <flavour> fteqw64.exe -basedir . -window -width 640 -height 480 +set vid_renderer vk +map {target_map}",
        "d3d9_dxvk1": f"kw-dxvk <flavour> dxvk-1 && kw-wine <flavour> fteqw64.exe -basedir . -window -width 640 -height 480 +set vid_renderer d3d9 +map {target_map}",
        "d3d11_dxvk1": f"kw-dxvk <flavour> dxvk-1 && kw-wine <flavour> fteqw64.exe -basedir . -window -width 640 -height 480 +set vid_renderer d3d11 +map {target_map}",
        "timedemo": f"kw-wine <flavour> fteqw64.exe -basedir . -window -width 640 -height 480 +set vid_renderer gl +timedemo {target_dem}",
    },
    "modes": modes,
}
with open(os.path.join(out_dir, "abi10-open-game-report.json"), "w", encoding="utf-8") as fh:
    json.dump(manifest, fh, indent=2)

# Strict assertions across gl_level, vk_level, and gl_timedemo.
gl = modes["gl_level"]
vk = modes["vk_level"]
td = modes["gl_timedemo"]
assert gl["rc"] == 0 and gl["waylanddrvLines"] > 0, gl
assert gl["frameA"] and gl["frameB"], gl
assert gl["frameA"]["stddevLuma"] > 5.0 and gl["frameA"]["distinctSampleColors"] >= 10, gl["frameA"]
assert gl["frameA"]["sha256"] != gl["frameB"]["sha256"], (gl["frameA"]["sha256"], gl["frameB"]["sha256"])
assert gl["frameDelta"]["pctPixelsChanged"] >= 1.0, gl["frameDelta"]

assert vk["rc"] == 0 and vk["waylanddrvLines"] > 0 and vk["vkInitialized"], vk
assert vk["frameA"] and vk["frameB"], vk
assert vk["frameA"]["stddevLuma"] > 5.0 and vk["frameA"]["distinctSampleColors"] >= 10, vk["frameA"]
assert vk["frameA"]["sha256"] != vk["frameB"]["sha256"], (vk["frameA"]["sha256"], vk["frameB"]["sha256"])
assert vk["frameDelta"]["pctPixelsChanged"] >= 1.0, vk["frameDelta"]

assert td["rc"] == 0 and td["waylanddrvLines"] > 0 and len(td["timedemoLines"]) >= 1, td
assert td["sfxCapture"] and td["sfxCapture"]["nonzeroSamples"] > 10000 and td["sfxCapture"]["rms"] > 100.0, td["sfxCapture"]

print("ABI10_OPEN_GAME_V2_SUMMARY", json.dumps({
    "gl_delta": gl["frameDelta"],
    "gl_sfx_rms": gl["sfxCapture"]["rms"] if gl["sfxCapture"] else 0,
    "gl_sfx_nonzero": gl["sfxCapture"]["nonzeroSamples"] if gl["sfxCapture"] else 0,
    "vk_init": vk["vkInitialized"],
    "vk_delta": vk["frameDelta"],
    "vk_sfx_rms": vk["sfxCapture"]["rms"] if vk["sfxCapture"] else 0,
    "vk_sfx_nonzero": vk["sfxCapture"]["nonzeroSamples"] if vk["sfxCapture"] else 0,
    "td_rc": td["rc"],
    "td_lines": td["timedemoLines"][:1],
    "td_sfx_rms": td["sfxCapture"]["rms"],
    "td_sfx_nonzero": td["sfxCapture"]["nonzeroSamples"],
}))
PY

rm -rf "$WINEPREFIX" /tmp/wl-rt /root/.asoundrc || true
