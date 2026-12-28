#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Validate Linux CIR diagnostics and summarize per-command intervals."""
import json
import os
from pathlib import Path
import re
import statistics
import subprocess
import sys

from paired import ORDERS, check


def run(group):
    if group not in (0, 1):
        raise ValueError("unexpected group")
    build = json.loads(Path("development/build.json").read_text())
    env = dict(os.environ, PAIR_MODE="hybrid", PAIR_COMPILER="compiler", WAFEX_CI_LINKED_MIB="32",
               WAFEX_CI_CIR_PROMOTE_THRESHOLD="128", WAFEX_CI_JIT_CAUSES="1",
               WAFEX_CI_KERNEL_CIR_REASONS="1", WAFEX_CI_WASM_COMPILE_TIMING="0",
               WAFEX_CI_COLD_PAIRING="0", WAFEX_CI_FORK_PC="0", PAIR_ISA="1",
               CIR_REMAP="1", CIR_LAUNCH="1", CIR_USERLAND="1", CIR_USERLAND_PIPELINE="1")
    raw = subprocess.check_output(["timeout", "160", "node", "consumer/trace/run.mjs",
                                   "runtime", "fixed", "candidate"], env=env, text=True)
    row = json.loads(raw)
    row["sdk"] = Path("packed/trace/unkernel.sha").read_text().strip()
    if row["sdk"] != "e84cf5f8b14578216a02278934975d557386a111":
        raise ValueError("unexpected SDK")
    if (row["compiler"] != build["hashes"]["compiler.wasm"] or
            row["kernel"] != build["hashes"]["kernel32.wasm"]):
        raise ValueError("unexpected compiler or kernel")
    e = row["execution"]
    p, k = e["preRA"], e["cirKernelReasons"]
    if not (p["mode"] == 1 and p["reuseStores"] == p["reuseHits"] == 0 and
            p["exportHits"] > 0 and k["execFatal"] == k["anomalies"] == 0 and
            k["promotions"] == e["stats"]["promoteRequests"] and
            k["budgetPrecheck"] + k["promotions"] + k["execRetries"] == e["stats"]["fallbackJit"]):
        raise ValueError("invalid kernel diagnostics or unexpected session mode")
    ORDERS["reasons" + str(group)] = "hybrid"
    check([row], "reasons" + str(group))
    for phase in ("launch", "userland", "userlandPipeline"):
        for r in row[phase]:
            if not r["correct"] or r["exitStatus"] != 0:
                raise ValueError("failed workload")
    Path("results.jsonl").write_text(json.dumps(row, separators=(",", ":")) + "\n")


def report(root):
    rows = {}
    for path in root.glob("*/results.jsonl"):
        m = re.search(r"(?:^|-)reasons([01])\Z", path.parent.name)
        if not m:
            continue
        i = int(m[1])
        if i in rows:
            raise ValueError("duplicate group")
        lines = path.read_text().splitlines()
        if len(lines) != 1:
            raise ValueError("incomplete group")
        rows[i] = json.loads(lines[0])
    if set(rows) != {0, 1}:
        raise ValueError("missing groups")
    for field in ("sdk", "compiler", "kernel", "executables", "node"):
        if rows[0][field] != rows[1][field]:
            raise ValueError("inconsistent " + field)
    print("## CIR kernel diagnostics\n")
    print("Pre-RA only (mode 1); session reuse is disabled. Each row is a median "
          "of two complete Linux boots. Counts are per command interval. "
          "Status codes are WafexColdIR2BStatus; auth names are kernel pre-exec rejects. "
          "Budget precheck is the pinned sidecar's fallback count minus promotions "
          "and executor retries. Input matches do not prove image identity.\n")
    print("| Phase | Round | JIT | Cold compiles | Budget precheck | Promotions | Exec retries | Auth rejects |")
    print("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |")
    details = []
    for phase in ("launch", "userland", "userlandPipeline"):
        for label in (("A","B","C","D") if phase == "launch" else ("A","B")):
            rounds = [next(r for r in row[phase] if r["round"] == label)["compileCalls"]
                      for row in rows.values()]
            med = lambda key: statistics.median(r.get(key, 0) for r in rounds)
            auth = statistics.median(sum(v for k,v in r.items() if k.startswith("kernelAuth:"))
                                     for r in rounds)
            print(f"| {phase} | {label} | {med('jit'):g} | {med('coldCompiles'):g} | "
                  f"{med('kernel:budgetPrecheck'):g} | {med('kernel:promotions'):g} | "
                  f"{med('kernel:execRetries'):g} | {auth:g} |")
            for r in rounds:
                detail = {k:v for k,v in r.items() if v and
                          (k.startswith(("kernelStatus:", "kernelAuth:", "coldReason:", "jitCause:"))
                           and not k.endswith((":elapsedMs", ":firstPcMs", ":firstPc", ":repeats",
                                               ":samePcSameInput", ":samePcChangedBytes",
                                               ":samePcChangedContext", ":sameBytesOtherPc",
                                               ":newBytes", ":inputUntracked")))}
                details.append({"phase":phase, "round":label, "counts":detail})
    print("\n### Per-boot reason counters\n")
    print(json.dumps(details, separators=(",", ":")))


if __name__ == "__main__":
    if sys.argv[1] == "run":
        run(int(sys.argv[2]))
    else:
        report(Path(sys.argv[2]))
