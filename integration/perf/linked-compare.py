#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Run or report six matched linked-memo treatments on Linux.

The existing codegen build supplies capacity.wasm and codegen-sdk.txt supplies
trace, sharing and segment revisions. Consumers and clean.ext4 are prepared by
the caller. Run each group in its own Linux runner; report all six together.
No SDK, compiler or guest artifact is built or downloaded by this script.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import statistics
import subprocess
import sys

from paired import ORDERS, check
import compare_codegen as cc

HERE = Path(__file__).resolve().parent
SDK_FILE = HERE / "codegen-sdk.txt"
SOURCES = {"base": "trace", "sharing": "sharing", "segment": "segment"}
ARMS = tuple(f"{impl}{size}" for impl in SOURCES for size in (32, 64))
# Williams design: each arm occupies each position once; each ordered pair
# occurs once as adjacent treatments across the six runners.
ORDER = (0, 1, 5, 2, 4, 3)
SHA = re.compile(r"[0-9a-f]{64}\Z")
REV = re.compile(r"[0-9a-f]{40}\Z")


def spec(arm):
    for impl, source in SOURCES.items():
        for size in (32, 64):
            if arm == f"{impl}{size}":
                return impl, source, size
    raise ValueError("unknown arm: " + arm)


def order(group):
    if not 0 <= group < 6:
        raise ValueError("group must be 0..5")
    return [ARMS[(i + group) % 6] for i in ORDER]


def sdk_pins():
    pins = {}
    for line in SDK_FILE.read_text().splitlines():
        if not line.strip():
            continue
        name, rev = line.split()
        if name in pins:
            raise ValueError("duplicate SDK pin: " + name)
        pins[name] = rev
    if any(not REV.fullmatch(pins.get(source, "")) for source in SOURCES.values()):
        raise ValueError("codegen-sdk.txt needs full trace, sharing and segment revisions")
    if len({pins[source] for source in SOURCES.values()}) != 3:
        raise ValueError("expected three distinct SDK revisions")
    return pins


def file_sha(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def validate_row(row, arm, sdk, compiler, kernel):
    _, source, size = spec(arm)
    if not (row.get("mode") == "hybrid" and row.get("sdk") == sdk[source] and
            row.get("compiler") == compiler and row.get("kernel") == kernel):
        raise ValueError(arm + ": SDK/compiler/kernel mismatch")
    ex = row["execution"]
    linked, cold, pre = ex["linked"], ex["cold"], ex["preRA"]
    # The segmented candidate deliberately caps its payload at 32 MiB.
    effective_size = min(size, 32) if source == "segment" else size
    if not (linked["maxEntries"] == 16384 and
            linked["maxPayloadBytes"] == effective_size * 1024 * 1024 and
            0 <= linked["bytes"] <= linked["maxPayloadBytes"] and
            linked["branchHintsEnabled"] and linked["twoPageEnabled"] and
            linked["expandedEnabled"] and linked.get("evictionObservation") is None):
        raise ValueError(arm + ": linked budget or policy mismatch")
    if source == "sharing" and not isinstance(linked.get("sharedInputBytes"), int):
        raise ValueError(arm + ": input sharing is not observable")
    if source == "segment":
        seg = linked.get("segments")
        if not isinstance(seg, dict) or not all(isinstance(seg.get(k), int) for k in (
                "promotions", "demotions", "probationEvictions", "protectedEvictions",
                "protectedEntries", "probationEntries")):
            raise ValueError(arm + ": segmented policy is not enabled")
    elif "segments" in linked:
        raise ValueError(arm + ": unexpected segmented policy")
    if not (cold["compileThrows"] == 0 and ex["stats"]["promotedEntries"] > 0 and
            ex["stats"]["rollbackFailed"] == 0 and
            ex["stats"]["registerWhileBusyViolations"] == 0 and
            pre["mode"] == 3 and pre["totalFrontendDecodes"] > 0 and
            pre["exportHits"] > 0 and pre["reuseHits"] > 0):
        raise ValueError(arm + ": missing execution/Pre-RA proof")
    if "wasmCompileTiming" in ex:
        raise ValueError(arm + ": timing instrumentation must be off")


def check_order(rows, group):
    if [r.get("arm") for r in rows] != order(group):
        raise ValueError("wrong arm order for linked" + str(group))
    name = "linked" + str(group)
    ORDERS[name] = " ".join(["hybrid"] * 6)
    check(rows, name)
    for row in rows:
        for phase, labels in (("launch", "ABCD"), ("userland", "AB"),
                              ("userlandPipeline", "AB")):
            rounds = row.get(phase)
            if (not isinstance(rounds, list) or len(rounds) != len(labels) or
                    {r.get("round") for r in rounds} != set(labels) or
                    any(r.get("correct") is not True or r.get("exitStatus") != 0 for r in rounds)):
                raise ValueError("invalid " + phase)


def run(group):
    sdk = sdk_pins()
    build = json.loads(Path("development/build.json").read_text())
    compiler = build["codegen"]["capacity"]["sha"]
    kernel = build["hashes"]["kernel32.wasm"]
    if not (SHA.fullmatch(compiler) and SHA.fullmatch(kernel)):
        raise ValueError("invalid artifact hashes")
    if (file_sha(Path("development/capacity.wasm")) != compiler or
            file_sha(Path("development/kernel32.wasm")) != kernel):
        raise ValueError("local compiler or kernel digest mismatch")
    for source in SOURCES.values():
        if Path("packed", source, "unkernel.sha").read_text().strip() != sdk[source]:
            raise ValueError(source + ": packed SDK revision mismatch")
    rows = []
    with open("results.jsonl", "x", encoding="utf-8") as out:
        for arm in order(group):
            _, source, size = spec(arm)
            subprocess.run(["cp", "--reflink=auto", "clean.ext4", "fixed/test.ext4"], check=True)
            env = dict(os.environ, PAIR_MODE="hybrid", PAIR_COMPILER="capacity",
                       WAFEX_CI_LINKED_MIB=str(size), WAFEX_CI_WASM_COMPILE_TIMING="0",
                       WAFEX_CI_COLD_PAIRING="0", WAFEX_CI_FORK_PC="0",
                       WAFEX_CI_LINKED_SEGMENTED="1" if source == "segment" else "0",
                       PAIR_ISA="1", CIR_REMAP="1", CIR_LAUNCH="1",
                       CIR_USERLAND="1", CIR_USERLAND_PIPELINE="1")
            raw = subprocess.check_output(
                ["timeout", "160", "node", f"consumer/{source}/run.mjs",
                 "runtime", "fixed", "candidate"], env=env, text=True)
            row = json.loads(raw)
            row.update(arm=arm, sdk=sdk[source])
            validate_row(row, arm, sdk, compiler, kernel)
            rows.append(row)
            print(json.dumps(row, separators=(",", ":")), file=out, flush=True)
            print("Completed", arm, flush=True)
    check_order(rows, group)


def read_groups(root):
    paths = {}
    for path in root.glob("*/results.jsonl"):
        match = re.search(r"(?:^|-)linked([0-5])\Z", path.parent.name)
        if match:
            index = int(match[1])
            if index in paths:
                raise ValueError("duplicate linked group")
            paths[index] = path
    if set(paths) != set(range(6)):
        raise ValueError("expected linked0..linked5/results.jsonl")
    sdk = sdk_pins()
    groups = []
    for index in range(6):
        rows = [json.loads(line) for line in paths[index].read_text().splitlines() if line.strip()]
        check_order(rows, index)
        groups.append({r["arm"]: r for r in rows})
    all_rows = [r for g in groups for r in g.values()]
    for field in ("kernel", "compiler", "executables", "node", "diagnosticOnly"):
        if len({json.dumps(r.get(field), sort_keys=True) for r in all_rows}) != 1:
            raise ValueError("inconsistent " + field)
    for row in all_rows:
        validate_row(row, row["arm"], sdk, all_rows[0]["compiler"], all_rows[0]["kernel"])
    # Compare output digests as well as the executable hashes.
    def signature(row):
        fixed = {(m["kind"], m["phase"], m["bytes"], m["offset"], m["loops"]): m["digest"]
                 for m in row["measurements"]}
        phases = {(phase, r["round"]): r.get("checksum", r.get("output"))
                  for phase in ("launch", "userland", "userlandPipeline") for r in row[phase]}
        return fixed, phases, set(row["isaSamples"])
    ref = signature(all_rows[0])
    if any(signature(r) != ref for r in all_rows[1:]):
        raise ValueError("workload results differ")
    return groups


def measures(row):
    result = cc.metrics(row)
    result["launch"] = cc.elapsed(row, "launch")
    launch = {r["round"]: r for r in row["launch"]}
    for label in "ABCD":
        result["launch_" + label] = cc.field(launch[label], "elapsedMs")
    result["jit_vm"] = cc.field(row, "execution", "calls")
    result["jit_shell"] = cc.field(row, "shellCompiles", "jit")
    result["jit_launch"] = cc.add(cc.field(r, "compileCalls", "jit") for r in launch.values())
    for key in ("totalFrontendDecodes", "totalRARuns", "exportHits", "exportDeclines",
                "reuseHits", "reuseRejects", "reuseStores"):
        result["pre_" + key] = cc.field(row, "execution", "preRA", key)
    # Preserve additional scalar counters from either experimental policy.
    linked = row["execution"]["linked"]
    for key in linked:
        if re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*", key):
            value = cc.field(linked, key)
            if value is not None:
                result["linked_" + key] = value
    for key, value in (linked.get("segments") or {}).items():
        if re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*", key) and cc.number(value) is not None:
            result["linked_segment_" + key] = value
    result["linked_payloadMiB"] = result.get("linked_bytes", 0) / (1024 * 1024) if "linked_bytes" in result else None
    result["linked_limitMiB"] = result.get("linked_maxPayloadBytes", 0) / (1024 * 1024) if "linked_maxPayloadBytes" in result else None
    for label, samples in row["isaSamples"].items():
        result["isa_" + label] = statistics.median(samples[8:]) / 1e6
    return result


def median_complete(values):
    return statistics.median(values) if values and all(v is not None for v in values) else None


def report(root):
    groups = read_groups(root)
    data = [{arm:measures(row) for arm, row in g.items()} for g in groups]
    times = ["shell", "launch", "launch_A", "launch_B", "launch_C", "launch_D",
             "userland", "pipeline", "total", "peak"]
    times += sorted(k for k in data[0][ARMS[0]] if k.startswith("isa_"))
    pairs = [(impl + str(size), "base" + str(size))
             for impl in ("sharing", "segment") for size in (32, 64)]
    pairs += [(impl + "64", impl + "32") for impl in SOURCES]
    print("## Linked memo comparisons\n")
    print("Six rotated same-runner groups. Times are milliseconds; peak is MiB. "
          "Ratios are medians of within-runner trial/reference ratios; lower wins. "
          "Total is userland plus pipeline. ISA uses samples 8..16.\n")
    diag = groups[0][ARMS[0]].get("diagnosticOnly")
    print("Segment64 requests 64 MiB but the pinned segmented policy caps it at 32 MiB; "
          "segment32 and segment64 are equal-budget controls.\n")
    print("Diagnostic only:", "unknown" if diag is None else str(diag).lower(), "\n")
    for trial, ref in pairs:
        print("###", trial, "/", ref, "\n")
        rows = []
        for key in times:
            pairs_for_key = [(g[trial].get(key), g[ref].get(key)) for g in data]
            pairs_for_key = [(a,b) for a,b in pairs_for_key if a is not None and b is not None]
            ratios = [a / b for a,b in pairs_for_key if b > 0]
            ratio = median_complete(ratios)
            rows.append([key, cc.fmt(median_complete([a for a,_ in pairs_for_key]), 3),
                         cc.fmt(median_complete([b for _,b in pairs_for_key]), 3),
                         f"{ratio:.3f}x" if ratio is not None else "—",
                         f"{sum(a < b for a,b in pairs_for_key)}/{len(pairs_for_key)}"])
        print(cc.table(["Metric", trial, ref, "Paired ratio", "Lower pairs"], rows), "\n")
    print("### Counters\n")
    print("Payload bytes are cache-owned bytes, not RSS. Key-absent and eviction counts "
          "do not establish byte or option reuse. Recent-key observation is disabled.\n")
    keys = ["jit_vm", "jit_shell", "jit_launch", "jit", "cold_compiles",
            "pre_totalFrontendDecodes", "pre_totalRARuns", "pre_exportHits", "pre_exportDeclines",
            "pre_reuseStores", "pre_reuseHits", "pre_reuseRejects",
            "linked_entries", "linked_payloadMiB", "linked_limitMiB", "linked_hits", "linked_misses",
            "linked_twoPageHits", "linked_branchHintHits", "linked_capacityEvictions",
            "linked_jitMissKeyAbsent", "linked_jitMissInputChanged", "linked_jitMissContextChanged",
            "linked_jitMissTwoPageContentChanged", "linked_jitMissOutputCapacity",
            "linked_jitMissOutputUnavailable"]
    extra = sorted({k for group in data for arm in ARMS for k in group[arm]
                    if k.startswith("linked_")} - set(keys) -
                   {"linked_bytes", "linked_maxPayloadBytes"})
    keys += extra
    print("JIT shell, launch and userland+pipeline counts cover those phases only; "
          "JIT VM and linked/Pre-RA counters cover the full VM. Cold compiles cover userland+pipeline.\n")
    print(cc.table(["Counter", *ARMS], [
        [key, *(cc.fmt(median_complete([g[a].get(key) for g in data]), 1) for a in ARMS)]
        for key in keys]))


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="command", required=True)
    runner = sub.add_parser("run")
    runner.add_argument("group", type=int, choices=range(6))
    reporter = sub.add_parser("report")
    reporter.add_argument("directory", type=Path)
    args = ap.parse_args()
    if args.command == "run":
        run(args.group)
    else:
        report(args.directory)


if __name__ == "__main__":
    main()
