#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
runtime=$(realpath "${1:?directory of verified Wasys runtime files}")
out=$(realpath -m "${2:?new output directory}")
mkdir "$out"
cd "$out"
cp --reflink=auto "$runtime/alpine.ext4" test.ext4
chmod u+w test.ext4
programs=(copy search)
if [[ ${WASYS_FP:-0} == 1 ]]; then programs+=(fp); fi
if [[ ${WASYS_DIV64:-0} == 1 ]]; then
  if [[ ${WASYS_FP:-0} == 1 || ${WASYS_FP64:-0} == 1 ]]; then
    echo "div64 cannot be combined with fp or fp64" >&2
    exit 2
  fi
  programs+=(div64)
fi
for program in "${programs[@]}"; do
  if [[ $program == fp ]]; then
    fp_flags=()
    label=FP_ONLY
    if [[ ${WASYS_FP64:-0} == 1 ]]; then
      fp_flags+=(-DFP_F64)
      label=FP_F64
    fi
    clang "${fp_flags[@]}" -nostdlib -static -Wl,--build-id=none -s "$here/fp.S" -o fp
  elif [[ $program == div64 ]]; then
    clang -nostdlib -static -Wl,--build-id=none -s "$here/div.S" -o div64
  else
    clang -O2 -fno-builtin -fno-stack-protector -nostdlib -static -msse2 -mno-avx \
      -Wl,--build-id=none -s "$here/$program.c" -o "$program"
  fi
  objdump -d "$program" > "$program.asm"
  "./$program" > "$program.log"
  if [[ $program == fp ]]; then
    grep -Fx "${label}_OK" fp.log
    test "$(grep -c "^${label} sample=" fp.log)" = 6
  elif [[ $program == div64 ]]; then
    grep -Fx "DIV64_OK" div64.log
    test "$(grep -c '^DIV64 case=[0-2] sample=warmup ns=' div64.log)" = 3
    test "$(grep -c '^DIV64 case=[0-2] sample=[1-6] ns=' div64.log)" = 18
  else
    grep -Fx "FIXED_${program^^}_OK" "$program.log"
    test "$(grep -c "^FIXED_${program^^} .*bytes=" "$program.log")" = 12
  fi
  # Modify only a copy. Never mount an image on the runner. Compare the
  # extracted bytes too, since debugfs can exit successfully on errors.
  debugfs -w -R "write $program /fixed-$program" test.ext4
  debugfs -R "dump /fixed-$program $program.back" test.ext4
  cmp "$program" "$program.back"
done
grep -qw movdqu copy.asm
grep -qw pcmpeqb search.asm
grep -qw pmovmskb search.asm
grep -Eq '\bbsf(l|q)?\b' search.asm
sha256sum "${programs[@]}" > hashes.txt
