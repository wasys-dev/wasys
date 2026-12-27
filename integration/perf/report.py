# SPDX-License-Identifier: MIT
"""Compare the same two x86 ELF programs under two SDK snapshots."""
import json
import statistics as stats
import sys

with open(sys.argv[1], encoding="utf-8") as stream:
    rows = [json.loads(line) for line in stream]
pairs = [("base", "candidate"), ("candidate", "base")] * 3
if [r["name"] for r in rows] != [name for pair in pairs for name in pair]:
    raise ValueError("expected six complete, alternately ordered pairs")
reference = rows[0]


def key(m):
    return (m["phase"], m["kind"], m["bytes"], m["offset"], m["loops"], m["digest"])


keys = [key(m) for m in reference["measurements"]]
for kind in ("FIXED_COPY", "FIXED_SEARCH"):
    first = [k[1:] for k in keys if k[:2] == ("first", kind)]
    repeat = [k[1:] for k in keys if k[:2] == ("repeat", kind)]
    if len(first) != 6 or first != repeat[::-1]:
        raise ValueError("missing reverse pass or digest mismatch")
if len(set(keys)) != 24:
    raise ValueError("expected twenty-four distinct stimulus/result combinations")
for row in rows:
    if any(row[k] != reference[k] for k in ("kernel", "compiler", "executables", "node")):
        raise ValueError("runtime or ELF changed within this comparison")
    if [key(m) for m in row["measurements"]] != keys:
        raise ValueError("different result or workload")
    if not (row["installed"] == row["released"] > 0 and row["active"] == row["exit"] == 0 and row["closed"]):
        raise ValueError("incomplete shutdown")


def describe(label, value):
    base, candidate = [], []
    for i in range(0, len(rows), 2):
        times = {r["name"]: value(r) for r in rows[i:i+2]}
        base.append(times["base"])
        candidate.append(times["candidate"])
    ratio = [b / a for a, b in zip(base, candidate)]
    print(f"{label:32} {stats.median(base):12.1f} {stats.median(candidate):12.1f} "
          f"{stats.median(ratio):7.3f} [{min(ratio):.3f}, {max(ratio):.3f}]")


print("Metric                                   Base    Candidate   Ratio [min, max]")
describe("Prompt (ms)", lambda row: row["promptMs"])
describe("Installed slots", lambda row: row["installed"])
for index, (phase, kind, size, offset, _, _) in enumerate(keys):
    describe(f"{phase} {kind[6:]} {size} +{offset} (ns)",
             lambda row: int(row["measurements"][index]["ns"]))
