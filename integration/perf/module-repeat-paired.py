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
    "group0": ("off", "observe", "repeat", "tiered", "tiered", "off"),
    "group1": ("tiered", "repeat", "observe", "off", "off", "tiered"),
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
                assert modules["instantiations"] == modules["lookups"]
                assert modules["instantiateFailures"] == 0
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
    print("## Tiered Module reuse on repeated Linux execs")
    print()
    print("Each boot runs the same BusyBox checksum four times (A–D) and checks a rewritten mapping. "
          "Observe, repeat and tiered include timing instrumentation. Each installation creates a fresh instance.")
    print()
    print("| Arm | A total ms | B–D total ms | B–D build ms | B–D instance ms | B–D lookup ms | Peak MiB |")
    print("|---|---:|---:|---:|---:|---:|---:|")
    for arm in ("off", "observe", "repeat", "tiered"):
        rs = [r for r in rows if r["arm"] == arm]
        first = median([r["launch"][0]["elapsedMs"] for r in rs])
        later = [x for r in rs for x in r["launch"][1:]]
        total = median([x["elapsedMs"] for x in later])
        peak = median([r["resources"]["peakKiB"] / 1024 for r in rs])
        times = ["—"] * 3 if arm == "off" else [
            f'{median([x["compileCalls"][key] for x in later]):.2f}'
            for key in ("moduleConstructMs", "moduleInstantiateMs", "moduleLookupMs")]
        print(f"| {arm} | {first:.1f} | {total:.1f} | " + " | ".join(times) + f" | {peak:.1f} |")
    print()
    print("| Arm | Wasm emits | Builds | Hits | Lookup ms | Instance ms | Build ms | Compiler ms |")
    print("|---|---:|---:|---:|---:|---:|---:|---:|")
    for arm in ("observe", "repeat", "tiered"):
        ms = [r["execution"]["modules"] for r in rows if r["arm"] == arm]
        vals = [str(round(median([m["compiler"]["wasmEmits"] for m in ms])))]
        vals += [str(round(median([m[key] for m in ms]))) for key in ("constructs", "hits")]
        vals += [f'{median([m[key] for m in ms]):.1f}'
                 for key in ("lookupMs", "instantiateMs", "constructMs")]
        vals += [f'{median([m["compiler"]["compileCallMs"] for m in ms]):.1f}']
        print(f"| {arm} | " + " | ".join(vals) + " |")
    print()
    print("Paired off/tiered ratios use median B–D per boot, then median within each group:")
    for group in groups:
        rs = [r for r in rows if r["group"] == group]
        times = {arm: median([median([x["elapsedMs"] for x in r["launch"][1:]])
                              for r in rs if r["arm"] == arm]) for arm in ("off", "tiered")}
        print(f'- {group}: {times["off"] / times["tiered"]:.3f}×')
    print()
    print("Size classes, full comparison counts and per-round deltas are in JSONL. "
          "Lookup includes hashing, copying and comparison; candidate bytes are an upper bound. "
          "Build and instance times do not include lazy compilation on first execution. "
          "Tiered requires at least 2 KiB and two builds of at least 0.1 ms each.")


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "run":
        run(sys.argv[2])
    elif len(sys.argv) >= 3 and sys.argv[1] == "report":
        report(sys.argv[2:])
    else:
        sys.exit("usage: module-repeat-paired.py run group0|group1 | report JSONL...")
