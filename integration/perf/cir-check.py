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
    if sum(bridge["declineKinds"].values()) != bridge["fallbackReasons"].get("declined", 0):
        raise ValueError("missing cold decline diagnostics")
    if len(row["simdProbe"]) != 2 or not all(v.endswith(" PASS") for v in row["simdProbe"]):
        raise ValueError("missing fixed SSE2 phase")
    heat = mode in ("heat", "heat-deferred")
    measured = stats["simdEntry"]
    if not (0 <= measured["vectorBlocks"] <= measured["blocks"] <= measured["insns"] <= 10):
        raise ValueError("CIR3 entry counter outside the fixed guest interval")
    if measured["monotonicNsReads"] < 4:
        raise ValueError("missing host monotonic clock for RDTSC")
    if mode in ("linked","compile","page-jit") and measured["blocks"]:
        raise ValueError("pure JIT executed a CIR3 block")
    if os.getenv("CIR_DIV") == "1" and row["division"] != "CIR_DIV_OK":
        raise ValueError("unexpected DIV result or SIGFPE delivery")
    if os.getenv("CIR_ALIGN") == "1":
        if row["alignment"] != "CIR_ALIGN_OK":
            raise ValueError("unexpected vector alignment fault behavior")
        if mode not in ("linked","compile","page-jit") and (measured["blocks"], measured["vectorBlocks"], measured["insns"]) != (1,1,10):
            raise ValueError("SSE2 entry block did not execute in the interpreter")
    hints = mode in ("reader-hints", "hints")
    expanded = mode in ("expanded", "reader-expanded", "page-expanded")
    two_page = mode in ("page-jit", "page-stacked", "page-expanded")
    linked_memo = row["cir"].get("linkedMemo", {})
    if two_page != bool(linked_memo.get("twoPageEnabled")) or two_page != (linked_memo.get("twoPageHits", 0) > 0):
        raise ValueError("two-page linked reuse not exercised as requested")
    stacked = expanded or mode in ("stacked", "reader-stacked", "page-stacked")
    reader = mode in ("reader", "reader-deferred", "reader-hints", "reader-stacked", "reader-expanded")
    if stacked:
        memo = row["cir"]["memo"]
        limit = (16384, 16 << 20) if expanded else (4096, 8 << 20)
        if ((memo["slotCount"], memo["storageLimitBytes"]) != limit or
                not 0 < memo["entries"] <= limit[0] or not 0 < memo["storageBytes"] <= limit[1]):
            raise ValueError("unexpected CIR memo capacity")
    avoided = bridge["fallbackReasons"].get("remembered_decline", 0)
    if (avoided > 0) != hints or avoided != row["cir"].get("declineMemo", {}).get("hits", 0):
        raise ValueError(f"{mode}: unexpected decline memo activity")
    if (bridge["declineKinds"].get("memory_write_unavailable", 0) > 0) != reader:
        raise ValueError(f"{mode}: unexpected store fallback behavior")
    deferred = stacked or hints or mode in ("deferred", "heat-deferred", "reader-deferred")
    refresh = heat or deferred or mode in ("refresh", "refresh-memo")
    h = stats["heat"]
    if h["promoteAfter"] != (128 if deferred else 32) or h["active"] != int(heat):
        raise ValueError(f"{mode}: promotion settings differ")
    if not (0 <= h["restored"] <= h["saved"] and 0 <= h["count"] <= 256 and
            (h["restored"] > 0) == heat and (h["inherited"] > 0) == heat):
        raise ValueError(f"{mode}: invalid eviction heat accounting")
    if stats["refresh"]["active"] != int(refresh) or (stats["refresh"]["recovered"] > 0) != refresh:
        raise ValueError(f"{mode}: missing or unexpected strict reauthorization")
    if (reader or refresh or mode in ("probe","memo","all")) and (bridge["emittedBytesByKind"]["jit"] or
                            not bridge["fallbackReasons"].get("declined")):
        raise ValueError("probe emitted unused Wasm or never declined")
    for k in ["realFexCirExports", "blocksExecuted", "insnsExecuted", "draftPublished"]:
        if (reader or refresh or mode in ("hybrid","probe","memo","all")) != (stats[k] > 0):
            raise ValueError(f"{mode}: unexpected {k}")
    for name, enabled in (("modules", ("module","both","all")),
                          ("linkedMemo", ("compile","both","all","stacked","reader-stacked")),
                          ("memo", ("memo","all","refresh-memo","heat","deferred","heat-deferred","reader","reader-deferred","reader-hints","hints","stacked","reader-stacked"))):
        expected = mode in enabled or (stacked and name == "memo") or ((stacked or two_page) and name == "linkedMemo")
        if expected != (row["cir"].get(name, {}).get("hits", 0) > 0):
            raise ValueError(f"{mode}: unexpected {name} activity")
