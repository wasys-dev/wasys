#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Build and check the native fixture. Optional argument keeps the ELF at
# that path for the Linux guest harness; otherwise the temporary ELF is removed.
set -euo pipefail
if [[ $(uname -s) != Linux || $(uname -m) != x86_64 || $# -gt 1 ]]; then
  echo 'usage on Linux x86-64: test-linked-reloc.sh [output-elf]' >&2
  exit 2
fi
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'python3 -c "import shutil,sys; shutil.rmtree(sys.argv[1])" "$tmp"' EXIT
out="$tmp/linked-reloc"
if [[ $# == 1 ]]; then out=$1; fi
cc -nostdlib -static -fno-pie -no-pie -Wl,--build-id=none,-z,noexecstack \
  "$here/linked-reloc.S" -o "$out"

python3 - "$out" <<'PY'
import hashlib
from pathlib import Path
import struct
import subprocess
import sys

path = Path(sys.argv[1]).resolve()
data = path.read_bytes()
eh = struct.unpack_from('<16sHHIQQQIHHHHHH', data)
assert eh[0][:7] == b'\x7fELF\x02\x01\x01' and eh[1] == 2 and eh[2] == 62
phoff, phsize, phnum = eh[5], eh[9], eh[10]
assert phsize == 56
ph = [struct.unpack_from('<IIQQQQQQ', data, phoff + i * phsize) for i in range(phnum)]
assert not any(p[0] == 3 for p in ph), 'dynamic interpreter'
assert all(not (p[1] & 1 and p[1] & 2) for p in ph if p[0] == 1), 'writable executable segment'

symbols = {}
for line in subprocess.check_output(['nm', '-n', str(path)], text=True).splitlines():
    fields = line.split()
    if len(fields) == 3 and fields[2].startswith('linked_'):
        symbols[fields[2]] = int(fields[0], 16)

def read_rx(address, length):
    for kind, flags, off, vaddr, _, filesz, _, _ in ph:
        if kind == 1 and flags == 5 and vaddr <= address and address + length <= vaddr + filesz:
            start = off + address - vaddr
            return data[start:start + length]
    raise AssertionError('range is not in an RX load segment')

pages = []
for suffix in ('a', 'b'):
    page = symbols['linked_page_' + suffix]
    entry = symbols['linked_entry_' + suffix]
    target = symbols['linked_target_' + suffix]
    end = symbols['linked_end_' + suffix]
    assert page % 4096 == 0 and entry - page == 0x200 and target - page == 0x1f0
    assert end - entry == 80 * 3 + 5
    body = read_rx(entry, end - entry)
    assert body[-5] == 0xe9
    displacement, = struct.unpack_from('<i', body, len(body) - 4)
    assert end + displacement == target
    pages.append((page, entry, target, end))
assert pages[0][0] != pages[1][0]
assert read_rx(pages[0][1], 4096 - 0x200) == read_rx(pages[1][1], 4096 - 0x200)
assert read_rx(pages[0][2], 6) != read_rx(pages[1][2], 6)
for suffix in ('A', 'B'):
    run = subprocess.run([str(path), suffix], capture_output=True, timeout=5)
    assert run.returncode == 0 and run.stdout == ('LINKED_PC_' + suffix + '_OK\n').encode()
    assert not run.stderr
bad = subprocess.run([str(path), 'X'], capture_output=True, timeout=5)
assert bad.returncode != 0 and not bad.stdout
print('LINKED_RELOC_NATIVE_OK sha256=' + hashlib.sha256(data).hexdigest())
for suffix, (page, entry, target, end) in zip(('A', 'B'), pages):
    print(f'{suffix} page={page:#x} entry={entry:#x} end={end:#x} target={target:#x}')
PY
