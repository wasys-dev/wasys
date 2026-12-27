# SPDX-License-Identifier: MIT
"""Compare the same two x86 ELF programs under two SDK snapshots."""
import json
from pathlib import Path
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


fixed_measurements = [m for m in reference["measurements"] if m["kind"].startswith("FIXED_")]
keys = [key(m) for m in fixed_measurements]
for kind in ("FIXED_COPY", "FIXED_SEARCH"):
    first = [k[1:] for k in keys if k[:2] == ("first", kind)]
    repeat = [k[1:] for k in keys if k[:2] == ("repeat", kind)]
    if len(first) != 6 or first != repeat[::-1]:
        raise ValueError("missing reverse pass or digest mismatch")
if len(set(keys)) != 24:
    raise ValueError("expected twenty-four distinct stimulus/result combinations")
div_reference = [m for m in reference["measurements"] if m["kind"] == "DIV64"]
div_signature = [(m["case"], m["sample"], m["qsum"], m["rsum"]) for m in div_reference]
expected_div_sums = {
    "0": ("0x445c184cbca2ffa0", "0x0000000051455be0"),
    "1": ("0x156819ce261f34e0", "0xfffffffffff46740"),
    "2": ("0xbd85684bda12cb00", "0x0000000000004e20"),
}
expected_div_signature = [
    (case, sample, *expected_div_sums[case])
    for case in ("0", "1", "2")
    for sample in ("warmup", "1", "2", "3", "4", "5", "6")
]
if div_reference and div_signature != expected_div_signature:
    raise ValueError("unexpected DIV64 results or incomplete samples")
bmi_reference = [m for m in reference["measurements"] if m["kind"] == "BMI2"]
bmi_signature = [(m["case"], m["sample"], m["pdep"], m["pext"]) for m in bmi_reference]
expected_bmi_order = [(case, sample) for case in ("32-contig", "32-sparse", "64-contig", "64-sparse")
                      for sample in ("warmup", "1", "2", "3", "4", "5", "6")]
if bmi_reference and [(m["case"], m["sample"]) for m in bmi_reference] != expected_bmi_order:
    raise ValueError("incomplete BMI2 samples")
pins = Path(sys.argv[1]).with_name("compiler-pair.json")
compilers = json.loads(pins.read_text()) if pins.exists() else None
if compilers and compilers["base"]["sha256"] == compilers["candidate"]["sha256"]:
    raise ValueError("expected different compilers")
for row in rows:
    expected = compilers[row["name"]]["sha256"] if compilers else reference["compiler"]
    if row["compiler"] != expected:
        raise ValueError("unexpected compiler")
    if any(row[k] != reference[k] for k in ("kernel", "executables", "node")):
        raise ValueError("runtime or ELF changed within this comparison")
    if [key(m) for m in row["measurements"] if m["kind"].startswith("FIXED_")] != keys:
        raise ValueError("different result or workload")
    divs = [m for m in row["measurements"] if m["kind"] == "DIV64"]
    if [(m["case"], m["sample"], m["qsum"], m["rsum"]) for m in divs] != div_signature:
        raise ValueError("different DIV64 result or workload")
    if any(int(m["ns"], 0) <= 0 for m in divs):
        raise ValueError("invalid DIV64 elapsed time")
    bmis = [m for m in row["measurements"] if m["kind"] == "BMI2"]
    if [(m["case"], m["sample"], m["pdep"], m["pext"]) for m in bmis] != bmi_signature:
        raise ValueError("different BMI2 result or workload")
    if any(int(m["ns"], 0) <= 0 for m in bmis):
        raise ValueError("invalid BMI2 elapsed time")
    if row.get("floats") or reference.get("floats"):
        samples = row["floats"]
        if [m["sample"] for m in samples] != ["warmup", "1", "2", "3", "4", "5"]:
            raise ValueError("incomplete floating point run")
        for m in samples:
            if (m["kind"] != reference["floats"][0]["kind"] or m["bits"] != reference["floats"][0]["bits"] or int(m["mxcsr"], 0) != 0x1fa0
                    or int(m["ns"], 0) <= 0):
                raise ValueError("unexpected vector bits, MXCSR or elapsed time")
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
if reference.get("floats"):
    label = "SSE2 f64" if reference["floats"][0]["kind"] == "FP_F64" else "SSE f32"
    describe(f"Packed {label} first (ns)", lambda r: int(r["floats"][0]["ns"], 0))
    describe(f"Packed {label} steady (ns)", lambda r: stats.median(int(m["ns"], 0) for m in r["floats"][1:]))
for index, (phase, kind, size, offset, _, _) in enumerate(keys):
    describe(f"{phase} {kind[6:]} {size} +{offset} (ns)",
             lambda row: int([m for m in row["measurements"] if m["kind"].startswith("FIXED_")][index]["ns"]))

if div_reference:
    for case, label in (("0", "zero-high udiv"), ("1", "sign-high idiv"),
                        ("2", "true-wide udiv control")):
        describe(f"DIV64 {label} steady (ns)", lambda row, case=case: stats.median(
            int(m["ns"], 0) for m in row["measurements"]
            if m["kind"] == "DIV64" and m["case"] == case and m["sample"] != "warmup"))

if bmi_reference:
    for case in ("32-contig", "32-sparse", "64-contig", "64-sparse"):
        describe(f"BMI2 {case} steady (ns)", lambda row, case=case: stats.median(
            int(m["ns"], 0) for m in row["measurements"]
            if m["kind"] == "BMI2" and m["case"] == case and m["sample"] != "warmup"))


if any("counters" in r for r in rows):
    for r in rows:
        c = r["counters"]
        one, two = c["singlePage"], c["twoPage"]
        jit = c["jit"]["kw_host_jit_compile"]
        if not (jit["available"] and jit["calls"] and one["calls"]):
            raise ValueError("compiler or installation hook missing")
        if any(x["throws"] for x in (one, two, jit)):
            raise ValueError("exception during observed compilation")
        retries = one["statusCounts"].get("needBranchPage", 0)
        staged = c["twoPageVariants"]["staged"]["calls"]
        fallback = c["twoPageVariants"]["declinedFallback"]["calls"]
        if retries != two["calls"] or staged + fallback != retries:
            raise ValueError("unaccounted branch-page retry")
        r["compile_ms"] = one["elapsedMs"] + two["elapsedMs"]
        r["code_bytes"] = one["successfulOutputBytes"] + two["successfulOutputBytes"]
    describe("Compiler imports (ms)", lambda r: r["compile_ms"])
    describe("JIT installation (ms)", lambda r: r["counters"]["jit"]["kw_host_jit_compile"]["elapsedMs"])
    describe("Bytes emitted", lambda r: r["code_bytes"])
    for name in ("base", "candidate"):
        data = [r["counters"] for r in rows if r["name"] == name]
        print(name, "median staged / declined / total retry ms:",
              stats.median(c["twoPageVariants"]["staged"]["calls"] for c in data),
              stats.median(c["twoPageVariants"]["declinedFallback"]["calls"] for c in data),
              stats.median(c["twoPage"]["elapsedMs"] for c in data))
