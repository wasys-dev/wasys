#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Create a fresh v0.1.0 source tree. Never overlay an existing checkout.
set -euo pipefail
out=${1:-wasys-sources-0.1.0}
mkdir -- "$out"
cd -- "$out"
base=https://github.com/wasys-dev/wasys/releases/download/v0.1.0
cat > checksums <<'SUMS'
fbfe24016591c5b46615d270d4eecc65a29046c176108a921e94ff68ee73cfdb  wasys-runtime-sources.tar.gz
d1e0cfa27bb3733c764fa73b5800726052a72fe0216e1a1c8be55dc160a46aa4  kwfex-build-checks.tar.gz
a2807bffd0864d20d453937cbc43d82158573e7a8a9b87b9150cd5cd50a86f92  kwfex-arithmetic.tar.gz
0ed7b4d5176ca7a1ad17c88070f0454b4432612bc60b0099524523b8c66a52e5  alpine-3.21.3-sources.tar.gz
SUMS
while read -r hash archive; do
  curl -fSL --retry 3 --proto '=https' "$base/$archive" -o "$archive"
  printf '%s  %s\n' "$hash" "$archive" | sha256sum -c -
done < checksums

# The two smaller archives supplement files in wasys-runtime.
for archive in wasys-runtime-sources.tar.gz kwfex-build-checks.tar.gz kwfex-arithmetic.tar.gz; do
  tar -xzf "$archive"
done
test -f wasys-runtime/BUILD-NOTES.md
echo 'Read wasys-runtime/BUILD-NOTES.md. Alpine sources are in alpine-3.21.3-sources.tar.gz.'
