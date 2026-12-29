# SPDX-License-Identifier: MIT
"""Import the linked compiler and matching runtime from one successful CI run.

Set LINKED_RUN, LINKED_SHA (full run head SHA), and GH_TOKEN. Run from the
repository root. The producer must put <name> in snapshot-<build>,
covered by SHA256SUMS. No sources are downloaded from GitHub.
"""

import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import zipfile

# Reuse the bounded GitHub API, artifact and checksum helpers.
spec = importlib.util.spec_from_file_location(
    "frontend_artifacts", Path(__file__).with_name("import-frontend.py"))
tools = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tools)

BRANCH = "codex/linked-rebind-cache"
MAX_SOURCE = 2 * 1024 * 1024
RUNTIME = (
    "fastmem-helpers-wasm.mjs",
    "linked-block-reuse.mjs",
    "linked-guest-pc.mjs",
    "snapshot-block.mjs",
    "snapshot-compiler.mjs",
)
EXPORTS = {
    "WafexCompileSnapshot", "WafexGetLastDecodedBytes",
    "WafexGetLinkedPCOffsetV1", "WafexGetLinkedPCObservationV1",
}


def open_artifact(artifact, run, head, build):
    source = artifact.get("workflow_run")
    if (not isinstance(source, dict) or source.get("id") != int(run)
            or source.get("head_sha") not in {head, build}
            or source.get("head_branch") != BRANCH):
        raise ValueError("artifact is not bound to the requested run")
    artifact_id, digest = tools.artifact_metadata(artifact, run, head, build)
    raw = tools.api(f"actions/artifacts/{artifact_id}/zip", tools.MAX_ARCHIVE)
    if (len(raw) != artifact["size_in_bytes"]
            or "sha256:" + hashlib.sha256(raw).hexdigest() != digest):
        raise ValueError("GitHub artifact size or digest mismatch")
    return zipfile.ZipFile(io.BytesIO(raw)), {
        "id": artifact_id, "digest": digest, "bytes": len(raw)}


def checksum_for(sums, name, data):
    expected = tools.checksum(
        sums, rb"([0-9a-f]{64})[ \t]+(?:\./)?" + re.escape(name.encode("ascii")), name)
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f"snapshot checksum mismatch: {name}")
    return expected


def git_tree(oid):
    if not isinstance(oid, str) or not re.fullmatch(tools.SHA, oid):
        raise ValueError("invalid Git tree ID")
    tree = json.loads(tools.api(f"git/trees/{oid}", tools.MAX_METADATA))
    if tree.get("sha") != oid or tree.get("truncated") is not False:
        raise ValueError("invalid or truncated Git tree")
    return tree["tree"]


def tree_entry(tree, name, kind, mode):
    entries = [e for e in tree if e.get("path") == name]
    if (len(entries) != 1 or entries[0].get("type") != kind
            or entries[0].get("mode") != mode
            or not re.fullmatch(tools.SHA, entries[0].get("sha", ""))):
        raise ValueError(f"missing or invalid Git {kind}: {name}")
    return entries[0]["sha"]


def runtime_tree(commit):
    root = git_tree(commit["tree"]["sha"])
    return git_tree(tree_entry(root, "runtime", "tree", "040000"))


def exports(data):
    """Read only the Wasm export section; reject malformed section lengths."""
    def u32(pos, end):
        value = 0
        for shift in range(0, 35, 7):
            if pos >= end:
                raise ValueError("truncated Wasm integer")
            byte = data[pos]
            pos += 1
            if shift == 28 and byte > 15:
                raise ValueError("oversized Wasm integer")
            value |= (byte & 127) << shift
            if not byte & 128:
                return value, pos
        raise ValueError("invalid Wasm integer")

    pos, found = 8, None
    while pos < len(data):
        section = data[pos]
        size, pos = u32(pos + 1, len(data))
        end = pos + size
        if end > len(data):
            raise ValueError("truncated Wasm section")
        if section == 7:
            if found is not None:
                raise ValueError("duplicate Wasm export section")
            found = {}
            count, pos = u32(pos, end)
            if count > 10000:
                raise ValueError("too many Wasm exports")
            for _ in range(count):
                length, pos = u32(pos, end)
                if length > 4096 or pos + length >= end:
                    raise ValueError("invalid Wasm export name")
                name = data[pos:pos + length].decode("utf-8")
                pos += length
                kind = data[pos]
                _, pos = u32(pos + 1, end)
                if name in found:
                    raise ValueError("duplicate Wasm export")
                found[name] = kind
            if pos != end:
                raise ValueError("invalid Wasm export section")
        pos = end
    return found or {}



def import_linked():
    output = Path("playground/dist/linked-compiler.wasm")
    runtime = output.parent / "linked-runtime"
    if runtime.is_symlink():
        raise ValueError("linked runtime directory must not be a symlink")
    output.unlink(missing_ok=True)
    if runtime.exists():
        for name in RUNTIME:
            (runtime / name).unlink(missing_ok=True)

    run = os.environ.get("LINKED_RUN", "")
    head = os.environ.get("LINKED_SHA", "")
    if not os.environ.get("GH_TOKEN"):
        raise ValueError("GH_TOKEN is required")
    if not re.fullmatch(r"[1-9][0-9]*", run) or not re.fullmatch(tools.SHA, head):
        raise ValueError("LINKED_RUN and LINKED_SHA must be a run ID and full lowercase SHA")

    info = json.loads(tools.api(f"actions/runs/{run}", tools.MAX_METADATA))
    if not (info.get("id") == int(run) and info.get("status") == "completed"
            and info.get("conclusion") == "success" and info.get("head_sha") == head
            and info.get("event") in {"pull_request", "push", "workflow_dispatch"}
            and info.get("head_branch") == BRANCH and info.get("path") == tools.WORKFLOW
            and (info.get("repository") or {}).get("full_name") == tools.REPOSITORY
            and (info.get("head_repository") or {}).get("full_name") == tools.REPOSITORY):
        raise ValueError("not the requested successful same-repository linked CI run")

    pages = json.loads(tools.api(
        f"actions/runs/{run}/artifacts?per_page=100", tools.MAX_METADATA, paginate=True))
    artifacts = [a for page in pages for a in page["artifacts"]]

    def matching(prefix):
        return [(m.group(1), a) for a in artifacts
                if (m := re.fullmatch(rf"{prefix}-({tools.SHA})", a.get("name", "")))]

    trials, snapshots = matching("experimental-cir"), matching("snapshot")
    if len(trials) != 1 or len(snapshots) != 1 or trials[0][0] != snapshots[0][0]:
        raise ValueError("missing, ambiguous or mismatched linked artifacts")
    build, trial_artifact = trials[0]
    commit = json.loads(tools.api(f"git/commits/{build}", tools.MAX_METADATA))
    if commit.get("sha") != build:
        raise ValueError("Git commit identity mismatch")
    if build != head:
        parents = commit.get("parents") or []
        if (info.get("event") != "pull_request" or len(parents) != 2
                or parents[1].get("sha") != head):
            raise ValueError("artifact build is not the requested PR merge")

    bundle, trial_receipt = open_artifact(trial_artifact, run, head, build)
    with bundle:
        compiler = tools.wasm(bundle, "cir-compiler.wasm")
        manifest = json.loads(tools.member(bundle, "cir-compiler-manifest.json", tools.MAX_MANIFEST))
    fex = manifest.get("fex_commit")
    expected = manifest.get("cir_compiler_wasm_sha256")
    if (manifest.get("wafex_commit") != build or not isinstance(fex, str)
            or not re.fullmatch(tools.SHA, fex)
            or type(manifest.get("cir_compiler_wasm_bytes")) is not int
            or manifest["cir_compiler_wasm_bytes"] != len(compiler)
            or hashlib.sha256(compiler).hexdigest() != expected
            or type(manifest.get("default_off_flags")) is not int
            or manifest["default_off_flags"] != 0):
        raise ValueError("experimental compiler provenance, size or checksum mismatch")
    if (not EXPORTS.issubset(set(manifest.get("trial_exports") or []))
            or not EXPORTS.issubset({name for name, kind in exports(compiler).items() if kind == 0})):
        raise ValueError("experimental compiler lacks linked function exports")
    trial_receipt["sha256"] = expected

    bundle, snapshot_receipt = open_artifact(snapshots[0][1], run, head, build)
    with bundle:
        sums = tools.member(bundle, "SHA256SUMS", tools.MAX_MANIFEST)
        baseline = tools.wasm(bundle, "compiler.wasm")
        baseline_sha = checksum_for(sums, "compiler.wasm", baseline)
        meta = tools.member(bundle, "MANIFEST.json", tools.MAX_MANIFEST)
        revisions = tools.member(bundle, "revisions.txt", 4096)
        checksum_for(sums, "MANIFEST.json", meta)
        checksum_for(sums, "revisions.txt", revisions)
        snapshot_manifest = json.loads(meta)
        if (snapshot_manifest.get("compiler_wasm_sha256") != baseline_sha
                or snapshot_manifest.get("wafex_int_commit") != build
                or snapshot_manifest.get("fex_commit") != fex
                or revisions.decode("ascii").splitlines() != [build, fex]):
            raise ValueError("snapshot and experimental compiler provenance differs")
        tree = runtime_tree(commit)
        sources, receipts = {}, {}
        for name in RUNTIME:
            path = name
            data = tools.member(bundle, path, MAX_SOURCE)
            digest = checksum_for(sums, path, data)
            oid = tree_entry(tree, name, "blob", "100644")
            blob_id = hashlib.sha1(b"blob " + str(len(data)).encode("ascii") + b"\0" + data).hexdigest()
            if blob_id != oid:
                raise ValueError(f"snapshot runtime differs from the build commit: {name}")
            data.decode("utf-8")
            sources[name] = data
            receipts[name] = {"git_blob": oid, "sha256": digest, "bytes": len(data)}
    snapshot_receipt["sha256"] = baseline_sha

    output.parent.mkdir(parents=True, exist_ok=True)
    runtime.mkdir(exist_ok=True)
    for name, data in sources.items():
        (runtime / name).write_bytes(data)
    output.write_bytes(compiler)
    print(json.dumps({"repository": tools.REPOSITORY, "workflow": tools.WORKFLOW,
                      "branch": BRANCH, "run": run, "head_sha": head, "build_sha": build,
                      "fex_sha": fex, "experimental": trial_receipt, "snapshot": snapshot_receipt,
                      "runtime": receipts, "output": str(output), "runtime_dir": str(runtime)},
                     sort_keys=True))


if __name__ == "__main__":
    import_linked()
