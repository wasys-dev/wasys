# SPDX-License-Identifier: MIT
"""Paired real Linux boots for per-VM WebAssembly.Module reuse."""
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys

# Counterbalance off/repeat timing. The observe arm measures construction
# without retaining modules; timings include instrumentation in both on arms.
ORDERS = {
    "group0": ("observe", "repeat", "off", "repeat", "repeat", "off"),
    "group1": ("repeat", "observe", "repeat", "off", "off", "repeat"),
}
CHECKSUM = "3186295498 19"


def run(group):
    order = ORDERS[group]
    output = Path(f"module-repeat-{group}.jsonl")
    with output.open("x") as out:
        for position, arm in enumerate(order):
            subprocess.run(["cp", "--reflink=auto", "clean.ext4", "fixed/test.ext4"], check=True)
            env = dict(os.environ, PAIR_MODE="hybrid", PAIR_COMPILER="control",
                       CIR_LAUNCH="1", CIR_REMAP="1")
            env.pop("MODULE_REUSE", None)
            if arm != "off":
                env["MODULE_REUSE"] = arm
            print(f"{group} position {position + 1}: {arm}", flush=True)
            raw = subprocess.check_output(
                ["timeout", "160", "node", "consumer/run.mjs", "runtime", "fixed", "candidate"],
                env=env, text=True)
            row = json.loads(raw)
            assert row["mode"] == "hybrid" and row["closed"] and row["exit"] == 0
            assert row["active"] == 0 and row["installed"] == row["released"] > 0
            assert row["remap"].startswith("CIR_REMAP_OK ")
            assert [r["round"] for r in row["launch"]] == list("ABCD")
            for r in row["launch"]:
                assert r["correct"] and r["exitStatus"] == 0 and r["checksum"] == CHECKSUM
                assert r["elapsedMs"] > 0
            modules = row["execution"].get("modules")
            if arm == "off":
                assert modules is None
            else:
                assert modules["mode"] == arm
                assert modules["constructFailures"] == modules["lookupFailures"] == 0
                assert modules["constructs"] + modules["hits"] == modules["lookups"] > 0
                assert modules["bytes"] <= 8 * 1024 * 1024
                assert modules["entries"] <= 8192
                assert modules["retainedBytes"] <= 4 * 1024 * 1024
                assert modules["retainedModules"] <= 512
                assert modules["compiler"]["calls"] > 0
                assert modules["compiler"]["wasmEmits"] > 0
                if arm == "observe":
                    assert modules["hits"] == modules["retainedModules"] == 0
            row.update(group=group, position=position, arm=arm)
            out.write(json.dumps(row, separators=(",", ":")) + "\n")
            out.flush()


def median(values):
    return statistics.median(values)


def report(paths):
    rows = [json.loads(line) for path in paths for line in Path(path).read_text().splitlines() if line]
    groups = sorted({r["group"] for r in rows})
    assert groups == sorted(ORDERS), groups
    for group in groups:
        rs = sorted((r for r in rows if r["group"] == group), key=lambda r: r["position"])
        assert [r["arm"] for r in rs] == list(ORDERS[group])
    fixed = [(r["kernel"], r["compiler"], tuple(r["executables"])) for r in rows]
    assert len(set(fixed)) == 1, "kernel, compiler or guest executable mismatch"
    print("## Module reuse on repeated Linux execs")
    print()
    print("Each boot runs the same BusyBox checksum four times (A–D) and checks a rewritten mapping. "
          "Observe and repeat include diagnostic overhead. Module hits still instantiate and install afresh.")
    print()
    print("| Arm | A ms | B–D ms | Peak MiB | Wasm emits | Module builds | Module hits | Compiler ms | Module build ms |")
    print("|---|---:|---:|---:|---:|---:|---:|---:|---:|")
    for arm in ("off", "observe", "repeat"):
        rs = [r for r in rows if r["arm"] == arm]
        first = median([r["launch"][0]["elapsedMs"] for r in rs])
        later = median([x["elapsedMs"] for r in rs for x in r["launch"][1:]])
        peak = median([r["resources"]["peakKiB"] / 1024 for r in rs])
        if arm == "off":
            fields = ["—"] * 5
        else:
            ms = [r["execution"]["modules"] for r in rs]
            fields = [str(round(median([m["compiler"]["wasmEmits"] for m in ms]))),
                      str(round(median([m["constructs"] for m in ms]))),
                      str(round(median([m["hits"] for m in ms]))),
                      f'{median([m["compiler"]["compileCallMs"] for m in ms]):.1f}',
                      f'{median([m["constructMs"] for m in ms]):.1f}']
        print(f"| {arm} | {first:.1f} | {later:.1f} | {peak:.1f} | " + " | ".join(fields) + " |")
    print()
    print("Paired off/repeat ratios use median B–D per boot, then median within each group:")
    for group in groups:
        rs = [r for r in rows if r["group"] == group]
        times = {arm: median([median([x["elapsedMs"] for x in r["launch"][1:]])
                              for r in rs if r["arm"] == arm]) for arm in ("off", "repeat")}
        print(f'- {group}: {times["off"] / times["repeat"]:.3f}×')
    print()
    print("Exact repeat counts, witness/module evictions and per-round compiler/build deltas are in the JSONL artifacts. "
          "Hash-only eviction candidates are diagnostic, not verified repeats.")


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "run":
        run(sys.argv[2])
    elif len(sys.argv) >= 3 and sys.argv[1] == "report":
        report(sys.argv[2:])
    else:
        sys.exit("usage: module-repeat-paired.py run group0|group1 | report JSONL...")
