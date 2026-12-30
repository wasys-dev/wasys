#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Pair KW_COLD_ROUND records from one CI runner at a time.

Usage: kwcold-report.py [--json] DIR [DIR ...]
Logs take precedence over python.jsonl. A log file is one runner, or a
(job, file) pair for gh run view --log output. Each JSONL must belong to one
runner. Put forward/reverse in the path or in the log's job name.
"""
import argparse
import json
import math
from pathlib import Path
import re
import sys

MODES = ("upstream-jit", "upstream-nojit", "upstream-wafex")
COLD = ("python0", "python1", "python2")
MARKER = re.compile(r"\bKW_COLD_ROUND\b\s*")
ORDER = re.compile(r"(?<![A-Za-z0-9])(forward|reverse)(?![A-Za-z0-9])", re.I)
ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
DECODER = json.JSONDecoder()


def number(value, label):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        raise ValueError("invalid " + label)
    return value


def normalize(record):
    mode = record["mode"]
    workload = record.get("workload", "python-squares")
    if not isinstance(workload, str) or not workload:
        raise ValueError("invalid workload")
    enabled = record.get("jitEnabled")
    if enabled is not None and mode in MODES[:2] and enabled is not (mode == MODES[0]):
        raise ValueError("unexpected JIT mode")
    stopped = record.get("stopped", record.get("stockStopped"))
    if stopped is not None and stopped is not True:
        raise ValueError("guest did not stop cleanly")
    if record.get("code", 0) != 0:
        raise ValueError("nonzero guest exit")

    # The log form already has cold deltas. python.jsonl has times and
    # cumulative samples instead; never subtract across different records.
    cold = record.get("cold")
    if cold is not None:
        if not isinstance(cold, list) or len(cold) != len(COLD):
            raise ValueError("invalid cold stages")
        if [s.get("stage") for s in cold] != list(COLD):
            raise ValueError("unexpected cold stage order")
        times = [number(s.get("ms"), s["stage"]) for s in cold]
        for s in cold:
            if "failed" in s and s["failed"] != 0:
                raise ValueError("failed compilation at " + s["stage"])
    else:
        times = record.get("times")
        samples = record.get("samples")
        if not isinstance(times, list) or len(times) != len(COLD):
            raise ValueError("invalid times")
        times = [number(v, k) for k, v in zip(COLD, times)]
        if not isinstance(samples, list) or [s.get("stage") for s in samples] != ["shell", *COLD, "python-hot-end", "kwcold-probe-ready", "kwcold-probe-first", "kwcold-probe-reuse", "kwcold-probe-exit", "exit"]:
            raise ValueError("invalid samples")
        if any(s.get("failed", 0) != 0 for s in samples):
            raise ValueError("failed compilation in samples")
    shell = number(record.get("shellMs"), "shellMs")
    hot = number(record.get("hotMs"), "hotMs")
    if not hot:
        raise ValueError("empty hot interval")
    exit_sample = record.get("exit")
    if exit_sample is None and isinstance(record.get("samples"), list) and record["samples"]:
        exit_sample = record["samples"][-1]
    if isinstance(exit_sample, dict) and exit_sample.get("failed", 0) != 0:
        raise ValueError("failed compilation at exit")
    sha = record.get("kernelSha", record.get("stockKernelSha"))
    if sha is not None and (not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{64}", sha)):
        raise ValueError("invalid kernel SHA")
    return {"workload": workload, "stopped": stopped, "kernelSha": sha,
            "ms": dict(zip(("shell", *COLD, "coldTotal", "hot"), [shell, *times, sum(times), hot]))}


def files_from(paths):
    found = set()
    for value in paths:
        p = Path(value).resolve()
        if p.is_file():
            found.add(p)
        elif p.is_dir():
            found.update(q for q in p.rglob("*") if q.is_file() and q.suffix.lower() in (".log", ".txt", ".jsonl"))
        else:
            raise ValueError("missing input: " + str(p))
    return sorted(found)


def log_records(path):
    with path.open(encoding="utf-8", errors="replace") as f:
        for n, line in enumerate(f, 1):
            line = ANSI.sub("", line)
            match = MARKER.search(line)
            if not match:
                continue
            tail = line[match.end():].lstrip()
            if not tail.startswith("{"):
                continue  # e.g. the logged command text
            prefix = line[:match.start()]
            job = prefix.split("\t", 1)[0].strip() if "\t" in prefix else ""
            try:
                record, _ = DECODER.raw_decode(tail)
                if not isinstance(record, dict) or record.get("mode") not in MODES:
                    raise ValueError("unknown mode")
                yield n, job, record, None
            except (ValueError, TypeError) as e:
                yield n, job, None, str(e)


def jsonl_records(path):
    with path.open(encoding="utf-8", errors="strict") as f:
        for n, line in enumerate(f, 1):
            if not line.strip():
                continue
            try:
                record = json.loads(line)
                if not isinstance(record, dict):
                    raise ValueError("expected an object")
                if record.get("mode") in MODES:
                    yield n, "", record, None
            except (ValueError, TypeError) as e:
                yield n, "", None, str(e)


def order_of(path, job):
    names = {s.lower() for s in ORDER.findall(str(path) + " " + job)}
    if len(names) != 1:
        raise ValueError("missing or ambiguous forward/reverse")
    return names.pop()


def summarize(runner, order, workload, records):
    counts = {mode: len(records.get(mode, [])) for mode in MODES}
    missing = [mode for mode, count in counts.items() if not count]
    duplicates = [mode for mode, count in counts.items() if count > 1]
    errors, arms = [], {}
    for mode in MODES:
        for location, rec in records.get(mode, []):
            try:
                arm = normalize(rec)
                if arm["workload"] != workload:
                    raise ValueError("workload mismatch")
                arms[mode] = arm
            except (ValueError, TypeError, AttributeError, KeyError) as e:
                errors.append(location + ": " + str(e))
    if not missing and not duplicates and not errors:
        a, b = (arms[mode]["kernelSha"] for mode in MODES[:2])
        if a and b and a != b:
            errors.append("JIT and no-JIT kernel SHA differ")
    result = {"runner": runner, "order": order, "workload": workload, "rounds": counts,
              "missing": missing, "duplicates": duplicates, "errors": errors}
    if missing or duplicates or errors:
        result["status"] = "incomplete" if missing and not duplicates and not errors else "invalid"
        return result
    result["status"] = "complete"
    result["evidence"] = {mode: {k: arms[mode][k] for k in ("kernelSha", "stopped")} for mode in MODES}
    result["stages"] = {}
    for stage in ("shell", *COLD, "coldTotal", "hot"):
        a, b, c = (arms[mode]["ms"][stage] for mode in MODES)
        ratio = lambda x, y: round(x / y, 3) if y else None
        result["stages"][stage] = {
            "ms": dict(zip(MODES, (a, b, c))),
            "ratios": {"nojit_over_jit": ratio(b, a), "wafex_over_jit": ratio(c, a),
                       "nojit_over_wafex": ratio(b, c)}}
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("paths", nargs="+")
    parser.add_argument("--json", action="store_true", help="emit a machine-readable report")
    args = parser.parse_args()
    paths = files_from(args.paths)
    logs, errors = [], []
    for path in paths:
        if path.suffix.lower() == ".jsonl":
            continue
        try:
            rows = list(log_records(path))
        except OSError as e:
            errors.append(str(e))
            continue
        if rows:
            logs.append((path, rows))
    jsonl = [p for p in paths if p.suffix.lower() == ".jsonl"]
    source = "logs" if logs else "jsonl"
    groups = {}
    streams = logs if logs else ((p, jsonl_records(p)) for p in jsonl)
    for path, rows in streams:
        try:
            for n, job, rec, error in rows:
                location = str(path) + ":" + str(n) + (" [" + job + "]" if job else "")
                if error:
                    errors.append(location + ": " + error)
                    continue
                try:
                    order = order_of(path, job)
                    workload = rec.get("workload", "python-squares")
                    if not isinstance(workload, str) or not workload:
                        raise ValueError("invalid workload")
                    # Different files/jobs are never paired, even if their
                    # order and workload match.
                    runner = str(path) + (" :: " + job if job else "")
                    key = (runner, order, workload)
                    groups.setdefault(key, {}).setdefault(rec["mode"], []).append((location, rec))
                except (ValueError, KeyError) as e:
                    errors.append(location + ": " + str(e))
        except (OSError, UnicodeError) as e:
            errors.append(str(path) + ": " + str(e))
    results = [summarize(*key, rows) for key, rows in sorted(groups.items())]
    workloads = sorted({r["workload"] for r in results})
    present = {(r["order"], r["workload"]) for r in results}
    missing_groups = [{"order": order, "workload": workload}
                      for order in ("forward", "reverse") for workload in workloads
                      if (order, workload) not in present]
    report = {"source": source, "ignoredJsonl": [str(p) for p in jsonl] if logs else [],
              "groups": results, "missingGroups": missing_groups, "errors": errors}
    if args.json:
        print(json.dumps(report, indent=2, allow_nan=False))
    else:
        print("source:", source, "(ratios > 1 mean the denominator is faster)")
        for r in results:
            print("\n", r["order"], r["workload"], r["status"], r["runner"])
            print("rounds:", r["rounds"], "missing:", r["missing"], "duplicates:", r["duplicates"])
            for err in r["errors"]:
                print("  error:", err)
            for stage, row in r.get("stages", {}).items():
                print(" ", stage, "ms", row["ms"], "ratios", row["ratios"])
        for item in missing_groups:
            print("missing group:", item)
        for err in errors:
            print("error:", err)
    if not results or errors or missing_groups or any(r["status"] != "complete" for r in results):
        return 2
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError) as exc:
        print("error:", exc, file=sys.stderr)
        sys.exit(2)
