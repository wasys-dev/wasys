#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
set -euo pipefail

out=${1:-out/wine-pe-baseline}
src=integration/upstream-wine-pe
mkdir -p "$out"

echo "=== Building pe_scene_probe.exe (x86_64 PE32+) ==="
x86_64-w64-mingw32-gcc -O2 -std=c11 -Wall -Wextra -Werror -s \
  -o "$out/pe_scene_probe.exe" \
  "$src/pe_scene_probe.c" \
  -lgdi32 -luser32 -lkernel32 -lopengl32

file "$out/pe_scene_probe.exe" | tee "$out/pe-metadata.txt"
x86_64-w64-mingw32-objdump -f "$out/pe_scene_probe.exe" | tee -a "$out/pe-metadata.txt"
imports_json=$(x86_64-w64-mingw32-objdump -p "$out/pe_scene_probe.exe" | awk '/DLL Name:/ {print $3}' | sort -u | jq -R . | jq -s .)
echo "PE_IMPORTS=$imports_json" | tee -a "$out/pe-metadata.txt"
pe_sha256=$(sha256sum "$out/pe_scene_probe.exe" | awk '{print $1}')
echo "PE_SHA256=$pe_sha256" | tee -a "$out/pe-metadata.txt"

WINE_BIN=$(command -v wine64 || command -v wine || { [ -x /usr/lib/wine/wine64 ] && echo /usr/lib/wine/wine64; } || true)
if [ -z "$WINE_BIN" ]; then
  echo "ERROR: neither wine64, wine, nor /usr/lib/wine/wine64 found" >&2
  exit 1
fi
WINE_VER=$("$WINE_BIN" --version)
echo "HOST_ARCH=$(uname -m) WINE_BIN=$WINE_BIN WINE_VER=$WINE_VER"

export WINEARCH=win64
export WINEPREFIX="$PWD/$out/wineprefix"
export WINEDLLOVERRIDES="mscoree,mshtml="
rm -rf "$WINEPREFIX"
mkdir -p "$WINEPREFIX"

echo "=== Initializing clean WINEARCH=win64 prefix (no Steam, no proprietary DLLs) ==="
WINEDEBUG=-all xvfb-run -a -s "-screen 0 640x480x24" "$WINE_BIN" wineboot --init

echo "=== Running headless capability & high-VA reservation probe ==="
WINEDEBUG=-all xvfb-run -a -s "-screen 0 640x480x24" "$WINE_BIN" "$out/pe_scene_probe.exe" --headless-diag > "$out/wine-headless.log"
cat "$out/wine-headless.log"

echo "=== Running GUI scene draw + click input + clean exit probe ==="
WINEDEBUG=-all xvfb-run -a -s "-screen 0 640x480x24" "$WINE_BIN" "$out/pe_scene_probe.exe" --gui --auto-click-ms 150 --auto-exit-ms 450 > "$out/wine-gui.log"
cat "$out/wine-gui.log"

echo "=== Capturing bounded WINEDEBUG=+virtual,+loaddll trace (separate non-timing run) ==="
WINEDEBUG=+virtual,+loaddll xvfb-run -a -s "-screen 0 640x480x24" "$WINE_BIN" "$out/pe_scene_probe.exe" --headless-diag > /dev/null 2> "$out/winedebug-full.log" || true
echo "WINEDEBUG_RAW_LINES=$(wc -l < "$out/winedebug-full.log")"
grep -E ':(virtual|loaddll):' "$out/winedebug-full.log" | head -n 120 > "$out/winedebug-virtual-summary.txt" || true
virtual_lines=$(grep -c ':virtual:' "$out/winedebug-full.log" || true)
echo "WINEDEBUG_VIRTUAL_LINES=$virtual_lines"
head -n 30 "$out/winedebug-virtual-summary.txt" || true
rm -f "$out/winedebug-full.log"

jq -n \
  --arg headlessLog "$out/wine-headless.log" \
  --arg guiLog "$out/wine-gui.log" \
  --arg peSha256 "$pe_sha256" \
  --arg peMachine "IMAGE_FILE_MACHINE_AMD64" \
  --argjson peImports "$imports_json" \
  --arg hostArch "$(uname -m)" \
  --arg wineVersionBanner "$WINE_VER" \
  --argjson virtualTraceLines "${virtual_lines:-0}" \
  '{headlessLog:$headlessLog, guiLog:$guiLog, peSha256:$peSha256, peMachine:$peMachine, peImports:$peImports, hostArch:$hostArch, wineVersionBanner:$wineVersionBanner, virtualTraceLines:$virtualTraceLines}' \
  > "$out/report-input.json"

node "$src/generate-report.mjs" "$out/report-input.json" "$out/wine-pe-baseline-report.json"
cat "$out/wine-pe-baseline-report.json" >> "$GITHUB_STEP_SUMMARY" || true
sha256sum "$out/pe_scene_probe.exe" "$out/wine-pe-baseline-report.json" "$out/wine-headless.log" "$out/wine-gui.log" > "$out/SHA256SUMS"
WINESERVER=$(command -v wineserver || { [ -x /usr/lib/wine/wineserver64 ] && echo /usr/lib/wine/wineserver64; } || true)
if [ -n "$WINESERVER" ]; then "$WINESERVER" -k || true; "$WINESERVER" -w || true; fi
rm -rf "$WINEPREFIX" || true
