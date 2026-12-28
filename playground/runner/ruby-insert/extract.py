# SPDX-License-Identifier: MIT
"""Collect bounded symbol disassembly from the pinned unmodified Ruby ELF."""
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
names = {"rb_id_table_insert", "rb_id_table_insert_key", "hash_table_raw_insert",
         "hash_table_extend", "rb_id_table_init", "round_capa"}
found = {}
for symtab in sections:
    if symtab[1] not in (2, 11) or symtab[9] != 24:
        continue
    strings = sections[symtab[6]]
    strtab = data[strings[4]:strings[4] + strings[5]]
    for off in range(symtab[4], symtab[4] + symtab[5], 24):
        name, info, _, index, addr, size = struct.unpack_from("<IBBHQQ", data, off)
        end = strtab.find(b"\0", name)
        symbol = strtab[name:end].decode(errors="replace") if end >= 0 else ""
        if not any(symbol == n or symbol.startswith(n + ".") for n in names) or info & 15 != 2 or not 0 < index < len(sections):
            continue
        if not 0 < size <= 4096:
            raise SystemExit("oversized function " + symbol)
        sec = sections[index]
        pos = sec[4] + addr - sec[3]
        if pos < sec[4] or pos + size > sec[4] + sec[5]:
            raise SystemExit("symbol outside section")
        value = {"address": hex(addr), "hex": data[pos:pos+size].hex()}
        if symbol in found and found[symbol] != value:
            raise SystemExit("inconsistent symbol " + symbol)
        found[symbol] = value
if "rb_id_table_insert" not in found:
    raise SystemExit("missing rb_id_table_insert")
out.mkdir(parents=True, exist_ok=True)
(out / "insert.json").write_text(json.dumps({
    "image": "ruby@sha256:116b27bdc5453ebb6f185d635b64cda3ab95415035b9467f8f21622762fbfe2f",
    "librarySha256": hashlib.sha256(data).hexdigest(),
    "symbols": found,
}, indent=2) + "\n")
with (out / "insert.disasm.txt").open("w") as f:
    for name in found:
        subprocess.run(["objdump", "-d", "--disassemble=" + name, str(lib)], stdout=f, check=True)
print("RUBY_INSERT_SYMBOLS", [(k, len(bytes.fromhex(v["hex"]))) for k, v in found.items()])
