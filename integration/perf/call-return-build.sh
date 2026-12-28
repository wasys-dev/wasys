#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
set -euo pipefail
runtime=$(realpath "$1")
out=$(realpath -m "$2")
mkdir "$out"
cp --reflink=auto "$runtime/alpine.ext4" "$out/test.ext4"
chmod u+w "$out/test.ext4"
src=$(cd "$(dirname "$0")" && pwd)
clang -nostdlib -static -fno-pie -no-pie -Wl,-e,_start,--build-id=none \
  -Wl,--section-start=.callprobe=0x29d00000,-z,separate-code \
  "$src/call-return.S" -o "$out/call-return.unstripped"
readelf -SW "$out/call-return.unstripped" |
  grep -Eq '\.callprobe[[:space:]]+PROGBITS[[:space:]]+0000000029d00000 .* AX([[:space:]]|$)'
nm -n --defined-only "$out/call-return.unstripped" |
  awk '$3 ~ /^return_site_[0-9]+$/ { print $1, $3 }' > "$out/call-return.sites"
test "$(wc -l < "$out/call-return.sites")" = 13
python3 - "$out/call-return.sites" "$out/call-return-sites.json" <<'PY'
import json, sys
from pathlib import Path
values = [int(line.split()[0], 16) for line in Path(sys.argv[1]).read_text().splitlines()]
assert len(set(values)) == 13 and all(0x29d00000 <= n < 0x29d01000 for n in values)
Path(sys.argv[2]).write_text(json.dumps(values) + "\n")
PY
"$out/call-return.unstripped" > "$out/call-return.log"
test "$(cat "$out/call-return.log")" = CALL_RETURN_OK
objdump -d -j .callprobe "$out/call-return.unstripped" > "$out/call-return.asm"
test "$(grep -Ec '[[:space:]]call[q]?[[:space:]]' "$out/call-return.asm")" = 13
strip --strip-all -o "$out/call-return" "$out/call-return.unstripped"
debugfs -w -R "write $out/call-return /fixed-call-return" "$out/test.ext4"
debugfs -R "dump /fixed-call-return $out/call-return.back" "$out/test.ext4"
cmp "$out/call-return" "$out/call-return.back"
sha256sum "$out/call-return" > "$out/hashes.txt"
