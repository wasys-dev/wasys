# SPDX-License-Identifier: MIT
"""Import the paired Z3 frontend compiler from one successful wafex CI run.

Set FRONTEND_RUN, FRONTEND_SHA (the full run head SHA), and GH_TOKEN. Outputs
playground/dist/reuse-compiler.wasm and, when published, frontend-baseline-compiler.wasm.
The producer's checksum log and snapshot manifest authenticate the module bytes
within the independently digest-checked GitHub artifacts.
"""

import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import zipfile

REPOSITORY = "wasys-dev/wafex"
WORKFLOW = ".github/workflows/ci.yml"
BRANCH = "codex/z3-cold-frontend-reuse"
SHA = r"[0-9a-f]{40}"
MAX_METADATA = 8 * 1024 * 1024
MAX_ARCHIVE = 256 * 1024 * 1024
MAX_WASM = 256 * 1024 * 1024
MAX_MANIFEST = 16 * 1024 * 1024
CHUNK = 1024 * 1024


def api(endpoint, limit, *, paginate=False):
    # Limit responses as they arrive; never forward gh's diagnostics or tokens.
    command = ["gh", "api"]
    if paginate:
        command += ["--paginate", "--slurp"]
    command.append(f"repos/{REPOSITORY}/{endpoint}")
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
        try:
            result = bytearray()
            while chunk := process.stdout.read(min(CHUNK, limit + 1 - len(result))):
                result.extend(chunk)
                if len(result) > limit:
                    raise ValueError("GitHub response exceeds size limit")
            if process.wait() != 0:
                raise ValueError("GitHub API request failed")
        except BaseException:
            process.kill()
            raise
    return result


def artifact_metadata(artifact, run, head, build):
    artifact_id = artifact.get("id")
    size = artifact.get("size_in_bytes")
    digest = artifact.get("digest")
    if (artifact.get("expired") is not False or type(artifact_id) is not int
            or artifact_id <= 0 or type(size) is not int or not 0 < size <= MAX_ARCHIVE
            or not isinstance(digest, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest)):
        raise ValueError("invalid artifact ID, size, expiry or GitHub SHA-256 digest")
    source = artifact.get("workflow_run")
    if source is not None:
        if (source.get("id") != int(run)
                or source.get("head_sha") not in {head, build}):
            raise ValueError("artifact does not belong to the requested workflow run")
    return artifact_id, digest


def open_artifact(artifact, run, head, build):
    artifact_id, digest = artifact_metadata(artifact, run, head, build)
    archive = api(f"actions/artifacts/{artifact_id}/zip", MAX_ARCHIVE)
    if "sha256:" + hashlib.sha256(archive).hexdigest() != digest:
        raise ValueError("GitHub artifact digest mismatch")
    return zipfile.ZipFile(io.BytesIO(archive)), {"id": artifact_id, "digest": digest}


def member(bundle, name, limit):
    matches = [entry for entry in bundle.infolist() if entry.filename == name]
    if (len(matches) != 1 or matches[0].is_dir()
            or not 0 < matches[0].file_size <= limit):
        raise ValueError(f"expected exactly one bounded {name}")
    with bundle.open(matches[0]) as stream:
        data = stream.read(limit + 1)
    if len(data) != matches[0].file_size:
        raise ValueError(f"invalid {name} size")
    return data


def wasm(bundle, name):
    data = member(bundle, name, MAX_WASM)
    if not data.startswith(b"\0asm\x01\0\0\0"):
        raise ValueError(f"invalid WebAssembly module: {name}")
    return data


def checksum(manifest, pattern, label):
    matches = [match.group(1).decode("ascii") for line in manifest.splitlines()
               if (match := re.fullmatch(pattern, line))]
    if len(matches) != 1:
        raise ValueError(f"missing or ambiguous checksum for {label}")
    return matches[0]


def import_frontend():
    run = os.environ.get("FRONTEND_RUN", "")
    head = os.environ.get("FRONTEND_SHA", "")
    if not os.environ.get("GH_TOKEN"):
        raise ValueError("GH_TOKEN is required")
    if not re.fullmatch(r"[1-9][0-9]*", run) or not re.fullmatch(SHA, head):
        raise ValueError("FRONTEND_RUN and FRONTEND_SHA must be a run ID and full lowercase SHA")

    info = json.loads(api(f"actions/runs/{run}", MAX_METADATA))
    if not (info.get("id") == int(run) and info.get("status") == "completed"
            and info.get("conclusion") == "success" and info.get("head_sha") == head
            and info.get("event") in {"pull_request", "push", "workflow_dispatch"}
            and info.get("head_branch") == BRANCH and info.get("path") == WORKFLOW
            and (info.get("repository") or {}).get("full_name") == REPOSITORY
            and (info.get("head_repository") or {}).get("full_name") == REPOSITORY):
        raise ValueError("not the requested successful same-repository Z3 frontend CI run")

    pages = json.loads(api(f"actions/runs/{run}/artifacts?per_page=100", MAX_METADATA, paginate=True))
    artifacts = [artifact for page in pages for artifact in page["artifacts"]]
    reuse = [(match.group(1), artifact) for artifact in artifacts
             if (match := re.fullmatch(rf"experimental-frontend-reuse-({SHA})", artifact.get("name", "")))]
    if not reuse:
        raise ValueError("missing experimental-frontend-reuse artifact; producer has not published it")
    if len(reuse) != 1:
        raise ValueError("ambiguous experimental-frontend-reuse artifacts")
    build, reuse_artifact = reuse[0]

    # For pull_request builds github.sha can be the synthetic merge commit,
    # while the run API reports the PR head. Verify the merge's second parent.
    if build != head:
        if info.get("event") != "pull_request":
            raise ValueError("frontend artifact SHA does not match the run head")
        commit = json.loads(api(f"git/commits/{build}", MAX_METADATA))
        parents = commit.get("parents") or []
        if commit.get("sha") != build or len(parents) != 2 or parents[1].get("sha") != head:
            raise ValueError("frontend artifact is not a merge of the requested head")

    snapshots = [artifact for artifact in artifacts
                 if re.fullmatch(rf"snapshot-{SHA}", artifact.get("name", ""))]
    if len(snapshots) > 1 or (snapshots and snapshots[0].get("name") != f"snapshot-{build}"):
        raise ValueError("ambiguous or mismatched baseline snapshot artifact")

    bundle, reuse_receipt = open_artifact(reuse_artifact, run, head, build)
    with bundle:
        compiler = wasm(bundle, "reuse-compiler.wasm")
        # The producer appends sha256sum's result to this log after execution.
        log = member(bundle, "checks/z3-w500-dyn-python.log", MAX_METADATA)
        expected = checksum(log, rb"([0-9a-f]{64})[ \t]+(?:[^\r\n]*/)?reuse-compiler\.wasm",
                            "reuse-compiler.wasm")
        if (hashlib.sha256(compiler).hexdigest() != expected or
                expected != "52708ef6f1b6411b752a83717f63c2994ea94d7c6425f053666e98a5e35599a6"):
            raise ValueError("reuse compiler checksum mismatch")
    reuse_receipt["sha256"] = expected

    baseline = None
    baseline_receipt = None
    fex_sha = None
    if snapshots:
        bundle, baseline_receipt = open_artifact(snapshots[0], run, head, build)
        with bundle:
            baseline = wasm(bundle, "compiler.wasm")
            manifest = member(bundle, "SHA256SUMS", MAX_MANIFEST)
            expected = checksum(manifest, rb"([0-9a-f]{64})[ \t]+(?:\./)?compiler\.wasm", "compiler.wasm")
            if hashlib.sha256(baseline).hexdigest() != expected:
                raise ValueError("baseline compiler checksum mismatch")
            revisions = member(bundle, "revisions.txt", 4096).decode("ascii").splitlines()
            if len(revisions) != 2 or revisions[0] != build or not re.fullmatch(SHA, revisions[1]):
                raise ValueError("baseline snapshot revision mismatch")
            fex_sha = revisions[1]
        baseline_receipt["sha256"] = expected

    output = Path("playground/dist/reuse-compiler.wasm")
    baseline_output = Path("playground/dist/frontend-baseline-compiler.wasm")
    output.parent.mkdir(parents=True, exist_ok=True)
    # A missing optional baseline must never leave an old file looking current.
    if baseline is None:
        baseline_output.unlink(missing_ok=True)
    else:
        baseline_output.write_bytes(baseline)
    output.write_bytes(compiler)
    print(json.dumps({"repository": REPOSITORY, "workflow": WORKFLOW, "branch": BRANCH,
                      "run": run, "head_sha": head, "build_sha": build, "fex_sha": fex_sha,
                      "reuse": reuse_receipt, "baseline": baseline_receipt,
                      "output": str(output), "baseline_output": str(baseline_output) if baseline else None},
                     sort_keys=True))


if __name__ == "__main__":
    import_frontend()
