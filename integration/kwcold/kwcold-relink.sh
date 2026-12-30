#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
patch=$here/kwcold-tier.patch
git -C "$UNKERNEL" apply --index "$patch"
(cd "$UNKERNEL" && "$ZIG" build -j"$JOBS" -Dkwemu-x86=true -Dkwemu-jit=false \
  -Dkwemu-wafex-hot=true -Dlib-optimize=ReleaseFast -Doptimize=ReleaseFast)
lib="$UNKERNEL/zig-out/lib/libkwemu.a"
test -s "$lib"
work="$RUNNER_TEMP"
binaryen_sha=2dc9c7813f5375db93d96ead4b78222fcc3e2677bbb832297af4797782a37489
# Pin Binaryen exactly as upstream's lowering step does.
archive="$work/binaryen.tar.gz"
if [[ ! -f "$archive" ]]; then
  curl -fsSL --retry 3 https://github.com/WebAssembly/binaryen/releases/download/version_133/binaryen-version_133-x86_64-linux.tar.gz -o "$archive.part"
  echo "$binaryen_sha  $archive.part" | sha256sum -c -
  mv "$archive.part" "$archive"
fi
echo "$binaryen_sha  $archive" | sha256sum -c -
if [[ ! -x "$work/binaryen-version_133/bin/wasm-opt" ]]; then
  tar -xzf "$archive" -C "$work"
fi
export WASM_OPT="$work/binaryen-version_133/bin/wasm-opt"
tc=$TOOLCHAIN/lld22/bin
mkdir -p "$OUT" "$work/kbuild"
make_cmd=(make -C "$LINUX_SRC" O="$work/kbuild" ARCH=wasm
  LLVM="$UNKERNEL/kernel/tools/fake-llvm/" REAL_LLVM="$tc/"
  CROSS_COMPILE=wasm64-unknown-unknown- HOSTCC=gcc)
"${make_cmd[@]}" kw_defconfig
grep -qx 'CONFIG_WASM_X86=y' "$work/kbuild/.config"
grep -qx 'CONFIG_NR_CPUS=1' "$work/kbuild/.config"
"${make_cmd[@]}" KWEMU="$lib" -j"$JOBS" vmlinux
"$WASM_OPT" "$work/kbuild/vmlinux" -g --strip-dwarf --memory64-lowering --table64-lowering -O2 -o "$OUT/hot32.wasm"
node --input-type=module - "$OUT/hot32.wasm" <<'JS'
import {readFileSync} from 'node:fs';
const mod=new WebAssembly.Module(readFileSync(process.argv[2]));
const names=WebAssembly.Module.imports(mod).map(i=>i.module+'.'+i.name);
if (!names.includes('unkernel.kw_host_wafex_hot') || names.includes('unkernel.kw_host_jit_compile'))
  throw Error('wrong CPU configuration: '+names.join(','));
JS
cp "$patch" "$OUT/"
(cd "$OUT" && sha256sum *.wasm *.patch | tee SHA256SUMS)
