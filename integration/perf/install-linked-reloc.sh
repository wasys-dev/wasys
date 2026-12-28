#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Install into the disposable test.ext4 produced by build.sh. debugfs may
# return success even on an error, so read the file back and compare it.
set -euo pipefail
if [[ $# != 1 || ! -d $1 ]]; then
  echo 'usage: install-linked-reloc.sh build-output-directory' >&2
  exit 2
fi
here=$(cd "$(dirname "$0")" && pwd)
out=$(cd "$1" && pwd)
test -f "$out/test.ext4"
cd "$out"
for file in linked-reloc linked-reloc.back linked-reloc.sha256; do
  if [[ -e $file ]]; then
    echo "refusing to overwrite $file" >&2
    exit 1
  fi
done
if debugfs -R 'stat /fixed-linked-reloc' test.ext4 2>/dev/null | grep -q '^Inode:'; then
  echo 'refusing to overwrite /fixed-linked-reloc' >&2
  exit 1
fi
bash "$here/test-linked-reloc.sh" "$out/linked-reloc"
debugfs -w -R 'write linked-reloc /fixed-linked-reloc' test.ext4
debugfs -R 'dump /fixed-linked-reloc linked-reloc.back' test.ext4
cmp linked-reloc linked-reloc.back
sha256sum linked-reloc > linked-reloc.sha256
sha256sum -c linked-reloc.sha256
