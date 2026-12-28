# SPDX-License-Identifier: MIT
"""Extract a named, bounded function from the unmodified Ruby ELF in CI."""
import hashlib
import json
import pathlib
import struct
import subprocess
import sys

lib, out = map(pathlib.Path, sys.argv[1:])
data = lib.read_bytes()
if data[:6] != b"\x7fELF\x02\x01" or struct.unpack_from("<H", data, 18)[0] != 62:
    raise SystemExit("expected little-endian x86-64 ELF")
shoff = struct.unpack_from("<Q", data, 40)[0]
entsize, count = struct.unpack_from("<HH", data, 58)
if entsize != 64 or not count:
    raise SystemExit("unsupported section table")
sections = [struct.unpack_from("<IIQQQQIIQQ", data, shoff + i * entsize) for i in range(count)]
found = []
for symtab in sections:
    if symtab[1] not in (2, 11) or symtab[9] != 24:
        continue
    strings = sections[symtab[6]]
    names = data[strings[4]:strings[4] + strings[5]]
    for off in range(symtab[4], symtab[4] + symtab[5], 24):
        name, info, _, index, addr, size = struct.unpack_from("<IBBHQQ", data, off)
        end = names.find(b"\0", name)
        if end < 0 or names[name:end] != b"rb_id_table_lookup" or info & 15 != 2:
            continue
        if not 0 < index < len(sections) or not 0 < size <= 1024:
            continue
        sec = sections[index]
        pos = sec[4] + addr - sec[3]
        if pos < sec[4] or pos + size > sec[4] + sec[5]:
            raise SystemExit("symbol outside section")
        found.append((addr, data[pos:pos + size]))
if not found or any(x != found[0] for x in found):
    raise SystemExit("missing or inconsistent rb_id_table_lookup symbol")
addr, code = found[0]
out.mkdir(parents=True, exist_ok=True)
record = {
    "image": "ruby@sha256:116b27bdc5453ebb6f185d635b64cda3ab95415035b9467f8f21622762fbfe2f",
    "librarySha256": hashlib.sha256(data).hexdigest(),
    "symbol": "rb_id_table_lookup",
    "address": hex(addr),
    "hex": code.hex(),
}
(out / "lookup.json").write_text(json.dumps(record, indent=2) + "\n")
with (out / "lookup.disasm.txt").open("w") as f:
    subprocess.run(["objdump", "-d", "--disassemble=rb_id_table_lookup", str(lib)], stdout=f, check=True)
print("RUBY_LOOKUP", hex(addr), len(code), "bytes")
