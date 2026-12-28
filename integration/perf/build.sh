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
if [[ ${CIR_REMAP:-0} == 1 ]]; then programs+=(remap); fi
if [[ ${CIR_SIMD:-0} == 1 ]]; then programs+=(cir-simd); fi
if [[ ${CIR_ALIGN:-0} == 1 ]]; then programs+=(align); fi
if [[ ${CIR_DIV:-0} == 1 ]]; then programs+=(div); fi
if [[ ${WASYS_DIV64:-0} == 1 ]]; then
  if [[ ${WASYS_FP:-0} == 1 || ${WASYS_FP64:-0} == 1 ]]; then
    echo "div64 cannot be combined with fp or fp64" >&2
    exit 2
  fi
  programs+=(div64)
fi
if [[ ${WASYS_BMI2:-0} == 1 ]]; then
  if [[ ${WASYS_FP:-0} == 1 || ${WASYS_FP64:-0} == 1 || ${WASYS_DIV64:-0} == 1 ]]; then
    echo "bmi2 cannot be combined with fp, fp64 or div64" >&2
    exit 2
  fi
  programs+=(bmi2)
fi
if [[ ${PAIR_ISA:-0} == 1 ]]; then programs+=(isa); fi
if [[ ${CIR_MIC:-0} == 1 ]]; then programs+=(mic mic-fault); fi
for program in "${programs[@]}"; do
  if [[ $program == mic || $program == mic-fault ]]; then
    clang -nostdlib -static -Wl,--build-id=none -s "$here/$program.S" -o "$program"
  elif [[ $program == fp ]]; then
    fp_flags=()
    label=FP_ONLY
    if [[ ${WASYS_FP64:-0} == 1 ]]; then
      fp_flags+=(-DFP_F64)
      label=FP_F64
    fi
    clang "${fp_flags[@]}" -nostdlib -static -Wl,--build-id=none -s "$here/fp.S" -o fp
  elif [[ $program == isa ]]; then
    clang -O2 -nostdlib -fno-builtin -fno-stack-protector -static -fno-pie -msse2 -mno-avx \
      -Wl,--build-id=none -s "$here/fixed.c" "$here/fixed.S" -o isa
  elif [[ $program == remap ]]; then
    clang -O2 -fno-builtin -fno-stack-protector -fno-pic -fno-pie \
      -nostdlib -static -Wl,-e,_start -Wl,--build-id=none -s \
      "$here/remap.c" -o remap
  elif [[ $program == align || $program == div ]]; then
    source=$program
    if [[ $program == div ]]; then source=div-fault; fi
    clang -nostdlib -static -fno-pie -Wl,-e,_start -Wl,--build-id=none -s "$here/$source.S" -o "$program"
  elif [[ $program == cir-simd ]]; then
    unstripped="$program.unstripped"
    clang -nostdlib -static -fno-pic -fno-pie -msse2 -mno-avx \
      -Wl,-e,_start -Wl,--build-id=none \
      -Wl,--section-start=.cirprobe=0x29c00000 -Wl,-z,separate-code \
      "$here/cir-simd.S" -o "$unstripped"
    simd_symbol=$(nm -S --defined-only "$unstripped" |
      awk '$4 == "simd_kernel" { print $1, $2; found++ } END { if (found != 1) exit 1 }')
    read -r simd_address simd_size <<< "$simd_symbol"
    test "$simd_address" = 0000000029c00000
    simd_size_bytes=$((16#$simd_size))
    test "$simd_size_bytes" -gt 0
    test "$simd_size_bytes" -le 4096
    test "$(stat -c %s "$unstripped")" -le 131072
    readelf -SW "$unstripped" |
      grep -Eq '\.cirprobe[[:space:]]+PROGBITS[[:space:]]+0000000029c00000 .* AX([[:space:]]|$)'
    readelf -W -l "$unstripped" | awk '
      $1 == "LOAD" {
        address = $3
        sub(/^0x0*/, "", address)
        if (address == "29c00000" && $7 == "R" && $8 == "E") found = 1
      }
      END { exit !found }
    '
    objdump -d -j .cirprobe --disassemble=simd_kernel "$unstripped" > "$program.cirprobe.asm"
    first_ops=$(awk '
      /<simd_kernel>:/ { active = 1; next }
      active && /^[[:space:]]*[[:xdigit:]]+:/ {
        print
        if (++count == 8) exit
      }
    ' "$program.cirprobe.asm")
    test "$(printf '%s\n' "$first_ops" | awk 'NF { count++ } END { print count + 0 }')" = 8
    if printf '%s\n' "$first_ops" |
      grep -Eq '[[:space:]](j[a-z0-9]*|callq?|retq?|mov[a-z0-9]*|stos[a-z0-9]*)[[:space:]]'; then
      exit 1
    fi
    if printf '%s\n' "$first_ops" | grep -Fq '('; then
      exit 1
    fi
    if printf '%s\n' "$first_ops" |
      grep -Ev '[[:space:]](paddw|psllw|psrlw|packuswb|punpcklbw|pxor)[[:space:]]' >/dev/null; then
      exit 1
    fi
    strip --strip-all -o "$program" "$unstripped"
    rm -f "$unstripped"
  elif [[ $program == div64 ]]; then
    clang -nostdlib -static -Wl,--build-id=none -s "$here/div.S" -o div64
  elif [[ $program == bmi2 ]]; then
    clang -mbmi2 -nostdlib -static -Wl,--build-id=none -s "$here/bmi2.S" -o bmi2
  else
    clang -O2 -fno-builtin -fno-stack-protector -nostdlib -static -msse2 -mno-avx \
      -Wl,--build-id=none -s "$here/$program.c" -o "$program"
  fi
  objdump -d "$program" > "$program.asm"
  if [[ $program == bmi2 ]]; then
    python3 "$here/validate-bmi2.py" "./bmi2" --emit-output > bmi2.log
  elif [[ $program == mic-fault ]]; then
    python3 - <<'PY'
from pathlib import Path
import signal, subprocess
r = subprocess.run(['./mic-fault'], stdout=subprocess.PIPE, timeout=10)
assert r.returncode == -signal.SIGSEGV and r.stdout == b'MIC_ARMED\n', (r.returncode, r.stdout)
Path('mic-fault.log').write_bytes(r.stdout + b'MIC_SIGSEGV\n')
PY
  else
    "./$program" > "$program.log"
  fi
  if [[ $program == mic || $program == mic-fault ]]; then
    grep -Eq '[[:space:]]jmp[q]?[[:space:]]+\*%r8' "$program.asm"
    if [[ $program == mic ]]; then test "$(cat mic.log)" = 'MIC_OK!'; fi
  elif [[ $program == fp ]]; then
    grep -Fx "${label}_OK" fp.log
    test "$(grep -c "^${label} sample=" fp.log)" = 6
  elif [[ $program == isa ]]; then
    grep -Fx FIXED_PASS isa.log
    test "$(grep -c '^DONE ' isa.log)" = 221
  elif [[ $program == remap ]]; then
    grep -Fx 'CIR_REMAP_OK first=11111111 second=22222222 child=33333333 parent=22222222 remap=44444444' remap.log
    test "$(grep -c '^CIR_REMAP_' remap.log)" = 1
  elif [[ $program == align ]]; then
    test "$(cat align.log)" = CIR_ALIGN_OK
  elif [[ $program == div ]]; then
    test "$(cat div.log)" = CIR_DIV_OK
    test "$(grep -Ec '[[:space:]]div[lq]?[[:space:]]+%ecx' div.asm)" -eq 3
    test "$(grep -Ec '[[:space:]]div[lq]?[[:space:]]+%rcx' div.asm)" -eq 3
  elif [[ $program == cir-simd ]]; then
    grep -Eq '^SSE2_LINUX phase=low iters=8 cycles=0x[0-9a-f]{16} checksum=0x0000000000001000 PASS$' cir-simd.log
    grep -Eq '^SSE2_LINUX phase=steady iters=200001 cycles=0x[0-9a-f]{16} checksum=0x0000000000000ff8 PASS$' cir-simd.log
    test "$(grep -c '^SSE2_LINUX ' cir-simd.log)" = 2
    grep -qw paddw cir-simd.asm
    grep -qw packuswb cir-simd.asm
    grep -qw psllw cir-simd.asm
    grep -qw psrlw cir-simd.asm
    if grep -Eq '\bv[a-z0-9]+\b' cir-simd.asm; then exit 1; fi
  elif [[ $program == div64 ]]; then
    grep -Fx "DIV64_OK" div64.log
    test "$(grep -c '^DIV64 case=[0-2] sample=warmup ns=' div64.log)" = 3
    test "$(grep -c '^DIV64 case=[0-2] sample=[1-6] ns=' div64.log)" = 18
  elif [[ $program == bmi2 ]]; then
    grep -Fx "BMI2_OK" bmi2.log
    test "$(grep -Ec '^BMI2 case=(32-contig|32-sparse|64-contig|64-sparse) sample=(warmup|[1-6]) ns=' bmi2.log)" = 28
    grep -qw pdep bmi2.asm
    grep -qw pext bmi2.asm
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
