#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Compare one CIR promotion threshold on matched Linux boots."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import re

import compare_codegen as cc
from paired import ORDERS, check

ARMS = {"base": 128, "deferred": 512}
SDK = "e84cf5f8b14578216a02278934975d557386a111"
PATCH = Path(__file__).with_name("cir-promotion-sdk.patch")


def digest(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        for part in iter(lambda: f.read(1024 * 1024), b""):
            h.update(part)
    return h.hexdigest()


def order(group):
    if group not in range(4):
        raise ValueError("group must be 0..3")
    return ("base", "deferred") if group in (0, 3) else ("deferred", "base")


def validate(row, arm, build):
    if not (row["mode"] == "hybrid" and row["kernel"] == build["hashes"]["kernel32.wasm"]
            and row["compiler"] == build["codegen"]["capacity"]["sha"]
            and row["sdk"] == SDK and row["patch"] == digest(PATCH)):
        raise ValueError("input mismatch: " + arm)
    ex = row["execution"]
    if not (ex["promotionThreshold"] == ARMS[arm] and ex["cold"]["compileThrows"] == 0
            and ex["stats"]["rollbackFailed"] == 0
            and ex["stats"]["registerWhileBusyViolations"] == 0
            and ex["stats"]["promotedEntries"] > 0 and ex["preRA"]["mode"] == 3
            and ex["preRA"]["reuseHits"] > 0 and ex["linked"]["maxPayloadBytes"] == 32 * 1024**2
            and ex["linked"]["branchHintsEnabled"] and ex["linked"]["twoPageEnabled"]
            and ex["linked"]["evictionObservation"] is None):
        raise ValueError("execution policy mismatch: " + arm)
    for phase, count in (("launch",4), ("userland",2), ("userlandPipeline",2)):
        if len(row[phase]) != count or not all(r["correct"] and r["exitStatus"] == 0 for r in row[phase]):
            raise ValueError("invalid " + phase)


def boot(arm, diagnostic=False):
    subprocess.run(["cp", "--reflink=auto", "clean.ext4", "fixed/test.ext4"], check=True)
    env = dict(os.environ, PAIR_MODE="hybrid", PAIR_COMPILER="capacity",
               WAFEX_CI_LINKED_MIB="32", WAFEX_CI_CIR_PROMOTE_THRESHOLD=str(ARMS[arm]),
               WAFEX_CI_JIT_CAUSES="1" if diagnostic else "0",
               WAFEX_CI_WASM_COMPILE_TIMING="0", WAFEX_CI_COLD_PAIRING="0",
               WAFEX_CI_FORK_PC="0", PAIR_ISA="1", CIR_REMAP="1",
               CIR_LAUNCH="1", CIR_USERLAND="1", CIR_USERLAND_PIPELINE="1")
    print("Booting", arm, "diagnostic" if diagnostic else "timed", flush=True)
    data = subprocess.check_output(["timeout", "160", "node", "consumer/trace/run.mjs",
                                    "runtime", "fixed", "candidate"], env=env, text=True)
    row = json.loads(data)
    row.update(arm=arm, sdk=SDK, patch=digest(PATCH))
    build = json.loads(Path("development/build.json").read_text())
    validate(row, arm, build)
    causes = row["execution"].get("jitCauses")
    if diagnostic:
        if not isinstance(causes, dict) or sum(x["calls"] for x in causes.values()) != row["execution"]["calls"]:
            raise ValueError("incomplete JIT cause accounting")
        for x in causes.values():
            if x["calls"] != x["firstPc"] + x["repeats"] + x["untracked"] or x["elapsedMs"] < 0:
                raise ValueError("invalid JIT cause accounting")
    elif causes is not None:
        raise ValueError("diagnostics must be off during timing")
    return row


def check_rows(rows, group):
    if tuple(r["arm"] for r in rows) != order(group):
        raise ValueError("wrong arm order")
    key = "promote" + str(group)
    ORDERS[key] = "hybrid hybrid"
    check(rows, key)


def run(group):
    if Path("packed/trace/unkernel.sha").read_text().strip() != SDK:
        raise ValueError("SDK revision mismatch")
    build = json.loads(Path("development/build.json").read_text())
    for name, expected in (("capacity.wasm", build["codegen"]["capacity"]["sha"]),
                           ("kernel32.wasm", build["hashes"]["kernel32.wasm"])):
        if digest(Path("development") / name) != expected:
            raise ValueError("artifact digest mismatch")
    rows = []
    with open("results.jsonl", "x", encoding="utf-8") as out:
        for arm in order(group):
            row = boot(arm)
            rows.append(row)
            print(json.dumps(row, separators=(",", ":")), file=out, flush=True)
    check_rows(rows, group)
    if group == 0:
        # Timers are deliberately confined to separate boots, outside paired samples.
        diagnostics = [boot(arm, True) for arm in ARMS]
        Path("causes.json").write_text(json.dumps({
            r["arm"]: {"threshold": r["execution"]["promotionThreshold"],
                       "calls": r["execution"]["calls"], "causes": r["execution"]["jitCauses"],
                       "cold": r["execution"]["cold"]["fallbackReasons"],
                       "promotions": r["execution"]["stats"]["promoteRequests"],
                       "fallbackJit": r["execution"]["stats"]["fallbackJit"],
                       "phases": {phase: [{"round": x["round"],
                           "jit": x["compileCalls"]["jit"],
                           "kernel": {k:x["compileCalls"][k] for k in
                                      ("promotionRequests", "fallbackJit", "authRejects", "invalidatedBeforeExec")},
                           "cold": {k:v for k,v in x["compileCalls"].items()
                                    if k.startswith(("coldReason:", "declineKind:"))},
                           "causes": {k.removeprefix("jitCause:"):v
                                      for k,v in x["compileCalls"].items() if k.startswith("jitCause:")}}
                           for x in r[phase]]
                           for phase in ("launch", "userland", "userlandPipeline")}}
            for r in diagnostics}, indent=2) + "\n")


def report(root):
    groups = {}
    for p in root.glob("*/results.jsonl"):
        match = re.search(r"(?:^|-)promote([0-3])\Z", p.parent.name)
        if not match:
            continue
        i = int(match[1])
        if i in groups:
            raise ValueError("duplicate group")
        rows = [json.loads(s) for s in p.read_text().splitlines() if s.strip()]
        check_rows(rows, i)
        groups[i] = {r["arm"]: r for r in rows}
    if set(groups) != set(range(4)):
        raise ValueError("expected four groups")
    rows = [r for group in groups.values() for r in group.values()]
    for field in ("sdk", "patch", "compiler", "kernel", "executables", "node"):
        if len({json.dumps(r[field], sort_keys=True) for r in rows}) != 1:
            raise ValueError("inconsistent " + field)
    keys = ("shell", "launch", "userland", "pipeline", "total", "peak", "jit")
    print("## CIR promotion threshold\n")
    print("Four matched groups; ratios are deferred (512) / base (128). Times in ms, peak in MiB.\n")
    values = []
    for group in groups.values():
        values.append({arm:{**cc.metrics(row), "launch":cc.elapsed(row, "launch")}
                       for arm,row in group.items()})
    out = []
    for key in keys:
        a = [g["deferred"].get(key) for g in values]
        b = [g["base"].get(key) for g in values]
        if any(x is None for x in a+b) or any(x <= 0 for x in b):
            continue
        out.append([key, cc.fmt(statistics.median(a), 3), cc.fmt(statistics.median(b), 3),
                    f"{statistics.median(x/y for x,y in zip(a,b)):.3f}x",
                    f"{sum(x<y for x,y in zip(a,b))}/4"])
    print(cc.table(["Metric", "512", "128", "Paired ratio", "Lower pairs"], out), "\n")
    for arm in ARMS:
        rr = [g[arm] for g in groups.values()]
        print(arm, "median full-VM JIT", statistics.median(r["execution"]["calls"] for r in rr),
              "promotion requests", statistics.median(r["execution"]["stats"]["promoteRequests"] for r in rr))
    paths = list(root.glob("*/causes.json"))
    if len(paths) != 1:
        raise ValueError("expected one separate diagnostic boot pair")
    diag = json.loads(paths[0].read_text())
    print("\n### Separate diagnostic boots\n")
    print("First means first actual compiler call for a virtual PC in that VM; same PC with "
          "different bytes is counted as a repeat. Policy bypass includes promotion and forced retry; "
          "the kernel does not expose their individual reason here. Times cover compiler calls only.\n")
    for arm in ARMS:
        print("####", arm, "\n")
        out = [[name, v["calls"], v["firstPc"], v["repeats"], v["untracked"],
                cc.fmt(v["elapsedMs"], 2), cc.fmt(v["firstPcMs"], 2)]
               for name,v in sorted(diag[arm]["causes"].items())]
        print(cc.table(["Cause", "Calls", "First PC", "Repeats", "Untracked",
                        "Compiler ms", "First PC ms"], out), "\n")
        print("Input matches compare exact bytes; different PC does not establish image identity. "
              "Context includes requested limit, memory pages and JIT options. "
              "Authorization counters are kernel totals, not per-compile attribution.\n")
        for phase, rounds in diag[arm]["phases"].items():
            for r in rounds:
                causes = r["causes"]
                print(phase, r["round"], "JIT", r["jit"], "kernel", r["kernel"],
                      "cold", r["cold"], "causes", json.dumps(causes, separators=(",", ":")))
        print("Cold fallbacks:", diag[arm]["cold"], "promotion requests:",
              diag[arm]["promotions"], "fallback JIT:", diag[arm]["fallbackJit"], "\n")


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("run")
    p.add_argument("group", type=int, choices=range(4))
    p = sub.add_parser("report")
    p.add_argument("root", type=Path)
    args = parser.parse_args()
    run(args.group) if args.command == "run" else report(args.root)


if __name__ == "__main__":
    main()
