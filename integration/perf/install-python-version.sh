#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Copy a real musl CPython executable and its dynamic dependencies into the
# disposable Linux test disk. The image is never used as the guest root.
set -euo pipefail
out=$(cd "${1:?pass build output directory}" && pwd)
disk="$out/test.ext4"
test -f "$disk"
tmp=$(mktemp -d)
cid=
cleanup() {
  if [[ -n $cid ]]; then docker rm -f "$cid" >/dev/null || true; fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
docker pull --platform linux/amd64 python:3.12-alpine
image=$(docker image inspect --format '{{.Id}}' python:3.12-alpine)
[[ $image =~ ^sha256:[0-9a-f]{64}$ ]]
docker image inspect --format '{{join .RepoDigests " "}}' "$image" > "$out/python-image.txt"
cid=$(docker create --platform linux/amd64 --entrypoint /usr/local/bin/python3.12 "$image" --version)
docker cp -L "$cid:/usr/local/bin/python3.12" "$tmp/python3"
chmod 755 "$tmp/python3"
docker run --rm --platform linux/amd64 --entrypoint /usr/local/bin/python3.12 "$image" --version > "$out/python-version.txt"
grep -Eq '^Python 3\.12\.[0-9]+$' "$out/python-version.txt"
docker run --rm --platform linux/amd64 --entrypoint /bin/sh "$image" -c \
  'ldd /usr/local/bin/python3.12' > "$tmp/ldd"
python3 - "$tmp/ldd" > "$tmp/deps" <<'PY'
import posixpath, re, sys
seen = set()
for line in open(sys.argv[1]):
    if 'not found' in line:
        raise SystemExit('unresolved Python dependency')
    m = re.match(r'\s*(\S+)\s+=>\s+(/\S+)', line)
    if not m:
        continue
    name, path = m.groups()
    if name.startswith(('libc.musl-', 'ld-musl-')) or '/ld-musl-' in path:
        continue
    path = posixpath.normpath(path)
    if not re.fullmatch(r'[A-Za-z0-9_.+-]+', name) or not re.fullmatch(r'/[A-Za-z0-9_./+-]+', path):
        raise SystemExit('unexpected dependency path')
    if name not in seen:
        print(name, path)
        seen.add(name)
if not any(name.startswith('libpython3.12') for name in seen):
    raise SystemExit('missing Python shared library')
PY
mkdir "$tmp/deps-out"
while read -r name path; do
  docker cp -L "$cid:$path" "$tmp/deps-out/$name"
done < "$tmp/deps"
exists() { debugfs -R "stat $1" "$disk" 2>/dev/null | grep -q '^Inode:'; }
for dir in /opt /opt/pybench /opt/pybench/bin /opt/pybench/lib; do
  if exists "$dir"; then
    [[ $dir == /opt ]] || { echo "Refusing existing $dir" >&2; exit 1; }
  else
    debugfs -w -R "mkdir $dir" "$disk" >/dev/null
    exists "$dir"
  fi
done
debugfs -w -R "write $tmp/python3 /opt/pybench/bin/python3" "$disk" >/dev/null
debugfs -w -R 'set_inode_field /opt/pybench/bin/python3 mode 0100755' "$disk" >/dev/null
debugfs -R "dump /opt/pybench/bin/python3 $tmp/check" "$disk" >/dev/null
cmp "$tmp/python3" "$tmp/check"
for file in "$tmp"/deps-out/*; do
  name=$(basename "$file")
  debugfs -w -R "write $file /opt/pybench/lib/$name" "$disk" >/dev/null
  debugfs -R "dump /opt/pybench/lib/$name $tmp/check-$name" "$disk" >/dev/null
  cmp "$file" "$tmp/check-$name"
done
(cd "$tmp" && sha256sum python3 deps-out/*) > "$out/python-fixture.sha256"
