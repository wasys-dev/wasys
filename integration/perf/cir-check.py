# SPDX-License-Identifier: MIT
import json
from pathlib import Path


rows = [json.loads(line) for line in Path("results.jsonl").read_text().splitlines()]
if [r["cir"]["variant"] for r in rows] != ["linked", "hybrid", "once", "once", "hybrid", "linked"]:
    raise ValueError("expected two opposite-order triplets")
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
    if (mode == "once") != (row["cir"]["bypass"] > 0):
        raise ValueError("unexpected repeat-PC bypass count")
    for k in ["realFexCirExports", "blocksExecuted", "insnsExecuted", "draftPublished"]:
        if (mode != "linked") != (stats[k] > 0):
            raise ValueError(f"{mode}: unexpected {k}")
