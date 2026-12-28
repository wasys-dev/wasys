# SPDX-License-Identifier: MIT
"""Disassemble only the locations reported by the Ruby diagnostic."""
import pathlib
import re
import subprocess

out = pathlib.Path("ruby-artifacts")
pcs = set()
for path in out.glob("boot-*.txt"):
    pcs.update(int(pc, 16) for pc in re.findall(
        r"METHOD_PROBE_BUG module=/usr/local/lib/libruby[^ ]* pc=(0x[0-9a-f]+)",
        path.read_text(errors="replace")))
for pc in sorted(pcs):
    with (out / ("ruby-code-" + hex(pc) + ".txt")).open("w") as f:
        subprocess.run(["objdump", "-d", "--start-address=" + hex(max(0, pc-128)),
                        "--stop-address=" + hex(pc+64), "/tmp/probe-libruby.so"],
                       stdout=f, check=True)
print("Ruby caller offsets:", [hex(pc) for pc in sorted(pcs)])
