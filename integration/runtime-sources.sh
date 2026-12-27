#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Export runtime sources separately from the SDK. Never execute fetched code.
set -euo pipefail
export GIT_TERMINAL_PROMPT=0
out=$(realpath -m "${1:?provide an empty output directory}")
mkdir "$out"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
root="$tmp/wasys-runtime"
mkdir "$root"
cp "$0" "$root/runtime-sources.sh"
cp "$(dirname "$0")/runtime-sources.md" "$root/README.md"
cp "$(dirname "$0")/runtime.sha256" "$root/"

checkout() {
  local project=$1 sha=$2 dir=$3
  [[ $sha =~ ^[a-f0-9]{40}$ ]]
  git init -q "$root/$dir"
  git -C "$root/$dir" -c fetch.fsckObjects=true fetch -q --depth=1 --no-tags "https://github.com/$project.git" "$sha"
  git -C "$root/$dir" checkout -q --detach "$sha"
  test "$(git -C "$root/$dir" rev-parse HEAD)" = "$sha"
  echo "$dir $project $sha" | tee -a "$root/REVISIONS"
}
checkout pithings/unkernel 81da182fb05da2259df2f1fc886f75b24cbddd40 unkernel
checkout wasys-dev/kwfex a0004db048f2c573b2bbc70690f6f1f43156e463 kwfex
checkout wasys-dev/wafex 1d64add8ffa83c3334ceb1963fbeb14647e67079 wafex
checkout wasys-dev/wafex 50ac7dde9feba586919676b0817eadb25099b87f build-tools
test "$(git -C "$root/kwfex" rev-parse HEAD:backends/wafex)" = e5a88e5ac28890240c5fd32163736a8445550595
test "$(git -C "$root/wafex" rev-parse HEAD:Source)" = ce7487da90a1c83c8409b577949afe67ad227c7b
test "$(git -C "$root/wafex" rev-parse HEAD:CodeEmitter)" = a61421f044866c5ab56558dc6351a4c9b766dfae
fex=$(git -C "$root/wafex" rev-parse HEAD:External/FEX)
test "$fex" = 45d877cb8df69df18ad72e17b7a23f3de78dd9ac
checkout wasys-dev/FEX "$fex" wafex/External/FEX
for dep in fmt:fmtlib/fmt range-v3:ericniebler/range-v3 xxhash:Cyan4973/xxHash unordered_dense:martinus/unordered_dense vixl:FEX-Emu/vixl; do
  path="External/${dep%%:*}"
  checkout "${dep#*:}" "$(git -C "$root/wafex/External/FEX" rev-parse "HEAD:$path")" "wafex/External/FEX/$path"
done
checkout gregkh/linux 5c986616994475d0e5f56f22dfddd2fadcd2c07b linux
series="$root/unkernel/kernel/patches/linux"
n=0
while read -r patch; do
  [[ $patch == *.patch && $patch != */* ]]
  git -C "$root/linux" apply --index --whitespace=nowarn "$series/$patch"
  n=$((n+1))
done < "$series/series"
tree=$(git -C "$root/linux" write-tree)
test "$n" = 57
test "$tree" = 19a12168f5c88b36da245afee0ef1bc86281b587
echo "linux patches=$n tree=$tree" | tee -a "$root/REVISIONS"
cp "$root/REVISIONS" "$out/"
tar --exclude='.git' --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$tmp" -cf - wasys-runtime | gzip -1n > "$out/wasys-runtime-sources.tar.gz"
(cd "$out"; sha256sum wasys-runtime-sources.tar.gz REVISIONS > SOURCE-SHA256SUMS)
