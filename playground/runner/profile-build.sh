#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# CI-only mirror of the pinned snapshot build. Never change or upload an SDK.
set -euo pipefail
cd wafex
git submodule update --init --depth 1 External/FEX
git -C External/FEX submodule update --init --depth 1 Source/Common/cpp-optparse \
  External/{fmt,xxhash,drm-headers,jemalloc_glibc,range-v3,unordered_dense,rpmalloc,Catch2,vixl,tracy,Vulkan-Headers,zydis}
curl -fsSL --retry 3 https://apt.llvm.org/llvm-snapshot.gpg.key -o "$RUNNER_TEMP/llvm.asc"
gpg --show-keys --with-colons "$RUNNER_TEMP/llvm.asc" | grep '^fpr:::::::::6084F3CF814B57C1CF12EFD515CF4D18AF4F7421:'
sudo install -m644 "$RUNNER_TEMP/llvm.asc" /etc/apt/keyrings/llvm.asc
echo 'deb [signed-by=/etc/apt/keyrings/llvm.asc] https://apt.llvm.org/noble/ llvm-toolchain-noble-22 main' |
  sudo tee /etc/apt/sources.list.d/llvm22.list
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends clang-22 lld-22 ninja-build zstd ccache wabt
base=https://github.com/wasys-dev/distro/releases/download/sdk-736384fad
archive="$RUNNER_TEMP/sdk-closure.nar.zst"
curl -fsSL --retry 3 "$base/sdk-manifest.json" -o "$RUNNER_TEMP/sdk.json"
echo "39df876c8534fe236fec3b2898c08ba974c4c0011344951e92a3ac477a1aaf78  $RUNNER_TEMP/sdk.json" | sha256sum -c -
if [[ ! -f "$archive" ]]; then curl -fsSL --retry 3 "$base/sdk-closure.nar.zst" -o "$archive"; fi
echo "$(jq -r .closureSha256 "$RUNNER_TEMP/sdk.json")  $archive" | sha256sum -c -
zstd -dc "$archive" | nix-store --import >/dev/null
sdk=$(jq -r .sdkPath "$RUNNER_TEMP/sdk.json")
export CMAKE_EXPORT_COMPILE_COMMANDS=ON WAFEX_BUILD_TARGETS=FEXOfflineCompiler CMAKE_BUILD_PARALLEL_LEVEL=3
export CMAKE_C_COMPILER_LAUNCHER=ccache CMAKE_CXX_COMPILER_LAUNCHER=ccache CCACHE_COMPILERCHECK=content
export CCACHE_DIR="$RUNNER_TEMP/ccache" CCACHE_MAXSIZE=600M WAFEX_SNAPSHOT_CCACHE=1
export WAFEX_CIR_TRIAL_OUTPUT="$RUNNER_TEMP/profile.wasm" WAFEX_SNAPSHOT_JOBS=3
python3 ../playground/runner/instrument-fex.py "$PWD"
scripts/build-fex-sdk-wasm64.sh --sdk-root "$sdk" --build-thunks OFF --software-mappings ON --code-arena ON \
  --source-dir "$PWD/External/FEX" --build-dir /tmp/wafex-wasm64-build
scripts/snapshot-ci/stage-and-build-snapshot.sh --repo-root "$PWD" --sdk-build-dir /tmp/wafex-wasm64-build --output-dir "$RUNNER_TEMP/snapshot"
sha256sum "$WAFEX_CIR_TRIAL_OUTPUT"
