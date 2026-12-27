# SPDX-License-Identifier: MIT
import json
import os
from pathlib import Path


rows = [json.loads(line) for line in Path("results.jsonl").read_text().splitlines()]
series = os.environ["CIR_SERIES"].split()
if [r["cir"]["variant"] for r in rows] != series + series[::-1]:
    raise ValueError("expected two opposite-order series")
for row in rows:
    mode = row["cir"]["variant"]
    stats = row["cir"]["stats"]
    print(mode, row["promptMs"], stats)
    if not (row["exit"] == row["active"] == 0 and row["closed"] and
            row["installed"] == row["released"] > 0 and len(row["measurements"]) == 24):
        raise ValueError("incomplete run")
    if any(row[k] != rows[0][k] for k in ["kernel", "compiler", "executables"]):
        raise ValueError("inputs differ")
    if any(stats[k] != 0 for k in ["fixtureCirExports", "rollbackFailed", "registerWhileBusyViolations"]):
        raise ValueError("cold IR invariant failure")
    if [r["checksum"] for r in row["userland"]] != ["3186295498 19"] * 2:
        raise ValueError("BusyBox checksum mismatch")
    if [(r["round"], r["exitStatus"], r["output"]) for r in row["userlandPipeline"]] != [
            (r, 0, "8:58:birch,oak,pine,maple,acacia,cedar,acacia,acacia") for r in ("A", "B")]:
        raise ValueError("BusyBox awk pipeline mismatch")
    if row["remap"] != "CIR_REMAP_OK first=11111111 second=22222222 child=33333333 parent=22222222 remap=44444444":
        raise ValueError("stale executable page or incorrect fork isolation")
    if not 0 <= sum(stats["reasons"].values()) <= stats["authRejects"]:
        raise ValueError("invalid authorization accounting")
    bridge = row["cir"]["bridge"]
    refresh = mode in ("refresh", "refresh-memo")
    if stats["refresh"]["active"] != int(refresh) or (stats["refresh"]["recovered"] > 0) != refresh:
        raise ValueError(f"{mode}: missing or unexpected strict reauthorization")
    if (refresh or mode in ("probe","memo","all")) and (bridge["emittedBytesByKind"]["jit"] or
                            not bridge["fallbackReasons"].get("declined")):
        raise ValueError("probe emitted unused Wasm or never declined")
    for k in ["realFexCirExports", "blocksExecuted", "insnsExecuted", "draftPublished"]:
        if (refresh or mode in ("hybrid","probe","memo","all")) != (stats[k] > 0):
            raise ValueError(f"{mode}: unexpected {k}")
    for name, enabled in (("modules", ("module","both","all")),
                          ("linkedMemo", ("compile","both","all")),
                          ("memo", ("memo","all","refresh-memo"))):
        if (mode in enabled) != (row["cir"].get(name, {}).get("hits", 0) > 0):
            raise ValueError(f"{mode}: unexpected {name} activity")
