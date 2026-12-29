# SPDX-License-Identifier: MIT
"""Identify sampled ELF code in the already verified OCI image, without execution."""
import collections
import hashlib
import json
import pathlib
import re
import struct
import subprocess
import tarfile
import tempfile

rows = json.loads(pathlib.Path("hot-prefix-64.json").read_bytes())
hits = collections.defaultdict(collections.Counter)
for row in rows:
    candidates = row.get("guest", {}).get("libraryCandidates", [])
    if len(candidates) == 1:
        item = candidates[0]
        hits[item["library"]][int(item["fileOffset"], 16)] += row["samples"]


def describe(label, data):
    assert data[:6] == b"\x7fELF\x02\x01" and struct.unpack_from("<H", data, 18)[0] == 62
    start, = struct.unpack_from("<Q", data, 32)
    size, count = struct.unpack_from("<HH", data, 54)
    with tempfile.NamedTemporaryFile() as f:
        f.write(data)
        f.flush()
        for off, weight in hits[label].most_common(20):
            for i in range(count):
                kind, flags, offset, addr, _, length = struct.unpack_from("<IIQQQQ", data, start+i*size)
                if kind == 1 and flags & 1 and offset <= off < offset+length:
                    pc = addr+off-offset
                    dump = subprocess.check_output(["objdump", "-d", "-M", "intel",
                        "--no-show-raw-insn", "--start-address="+hex(pc),
                        "--stop-address="+hex(pc+100), f.name], text=True)
                    ops = []
                    symbol = "?"
                    for line in dump.splitlines():
                        if "<" in line and line.endswith(">:"):
                            symbol = line.split("<",1)[1][:-2]
                        m = re.match(r"^\s*[0-9a-f]+:\s+([a-z0-9]+)\s*(.*)", line)
                        if not m:
                            continue
                        op = m[1]
                        ops.append(op + ("[mem]" if "[" in m[2] else ""))
                        if op.startswith("j") or op in ("ret","call") or len(ops)>=12:
                            break
                    print("GUEST_PATH", label, hex(off), weight, symbol, " ".join(ops))
                    break


found = set()
for blob in pathlib.Path(".oci-python").iterdir():
    if not blob.is_file() or not re.fullmatch("[0-9a-f]{64}", blob.name):
        continue
    if hashlib.sha256(blob.read_bytes()).hexdigest() != blob.name:
        raise ValueError("OCI digest mismatch")
    try:
        with tarfile.open(blob, "r:*") as archive:
            for member in archive:
                label = pathlib.PurePosixPath(member.name).name
                if label not in hits or not member.isfile() or member.size > 96*1024**2:
                    continue
                data = archive.extractfile(member).read()
                if data.startswith(b"\x7fELF"):
                    describe(label, data)
                    found.add(label)
    except tarfile.ReadError:
        continue
print("GUEST_PATH_FILES", sorted(found))
assert found, "No hot ELF in the pinned image"
