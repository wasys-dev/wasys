#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# CI fixture only. Pin the exact Node index and Linux amd64 manifest used
# for the baseline, so registry availability never selects a different image.
set -euo pipefail
: "${PAIRED_OCI:?set PAIRED_OCI}"
index=5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
amd64=01355dab29982267565decbea1a3aa4a033dc5ab3452ad4df1fe412562b4bbbf
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$PAIRED_OCI"
for host in docker.io mirror.gcr.io; do
  image=docker://$host/library/node
  if skopeo inspect --raw "$image@sha256:$index" > "$work/index" &&
      skopeo copy --preserve-digests --retry-times 2 "$image@sha256:$amd64" "dir:$work/$host"; then
    dir="$work/$host"
    break
  fi
done
: "${dir:?pinned OCI fixture unavailable}"
verify() {
  echo "$1  $2" | sha256sum -c -
  cp "$2" "$PAIRED_OCI/$3"
}
verify "$index" "$work/index" manifests-26-alpine
verify "$amd64" "$dir/manifest.json" "manifests-sha256:$amd64"
jq -e --arg ref "sha256:$amd64" 'any(.manifests[]; .digest == $ref and .platform.os == "linux" and .platform.architecture == "amd64")' "$work/index"
for digest in $(jq -r '.config.digest, .layers[].digest' "$dir/manifest.json"); do
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]
  verify "${digest#sha256:}" "$dir/${digest#sha256:}" "blobs-$digest"
done
