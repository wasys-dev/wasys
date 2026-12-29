# SPDX-License-Identifier: MIT
"""Import the verified Python drain kernel from a successful kwfex CI run."""

import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import zipfile

REPOSITORY = "wasys-dev/kwfex"
WORKFLOW = ".github/workflows/hybrid.yml"
BRANCHES = {"codex/hybrid-transient-headroom"}
MAX_METADATA = 8 * 1024 * 1024
MAX_ARCHIVE = 256 * 1024 * 1024
MAX_KERNEL = 512 * 1024 * 1024
CHUNK = 1024 * 1024


def api(endpoint, limit, *, paginate=False):
    # Bound the response while reading it. Keep gh's diagnostics private so
    # authentication details cannot be included in CI output.
    command = ["gh", "api"]
    if paginate:
        command += ["--paginate", "--slurp"]
    command.append(f"repos/{REPOSITORY}/actions/{endpoint}")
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


def import_drain():
    run = os.environ["DRAIN_RUN"]
    sha = os.environ["DRAIN_SHA"]
    if not os.environ.get("GH_TOKEN"):
        raise ValueError("GH_TOKEN is required")
    if not re.fullmatch(r"[1-9][0-9]*", run) or not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("DRAIN_RUN and DRAIN_SHA must be a run ID and full lowercase SHA")

    info = json.loads(api(f"runs/{run}", MAX_METADATA))
    branch = info.get("head_branch")
    if not (info.get("id") == int(run) and info.get("status") == "completed"
            and info.get("conclusion") == "success" and info.get("head_sha") == sha
            and info.get("event") in {"push", "workflow_dispatch"}
            and branch in BRANCHES and info.get("path") == WORKFLOW
            and (info.get("head_repository") or {}).get("full_name") == REPOSITORY):
        raise ValueError("not the requested successful kwfex hybrid workflow run")

    pages = json.loads(api(f"runs/{run}/artifacts?per_page=100", MAX_METADATA, paginate=True))
    artifacts = [artifact for page in pages for artifact in page["artifacts"]
                 if artifact.get("name") == f"experimental-linux-cir-{sha}"]
    if len(artifacts) != 1 or artifacts[0].get("expired") is not False:
        raise ValueError("expected exactly one unexpired drain artifact")
    artifact = artifacts[0]
    artifact_id = artifact.get("id")
    size = artifact.get("size_in_bytes")
    digest = artifact.get("digest")
    if (type(artifact_id) is not int or artifact_id <= 0 or type(size) is not int
            or not 0 < size <= MAX_ARCHIVE or not isinstance(digest, str)
            or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest)):
        raise ValueError("invalid artifact ID, size or GitHub SHA-256 digest")

    archive = api(f"artifacts/{artifact_id}/zip", MAX_ARCHIVE)
    if "sha256:" + hashlib.sha256(archive).hexdigest() != digest:
        raise ValueError("GitHub artifact digest mismatch")
    with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
        manifest = json.loads(bundle.read("result/manifest.json"))
        if (manifest.get("schema") != "track-b-abi10-formal-bundle-v1"
                or manifest.get("kernel_cpus") != 1
                or manifest.get("wafex_int_commit") != "1a2875c406abd78e403be989f72cde06fc5d9044"):
            raise ValueError("mismatched CPU runtime")
        cache = manifest["codecache_o_sha256"]
        if (not re.fullmatch(r"[0-9a-f]{64}", cache)
                or cache != manifest["runtime_objects"]["codecache.o"]
                or manifest["external_cache_cap"] != 65536
                or f"codecache.o db7004a3a33dff7f2b9a75af8b8353a66958de34 transient_reserve=1 sha256={cache}"
                not in bundle.read("wafex-ci-external/revisions.txt").decode().splitlines()):
            raise ValueError("missing verified Wafex transient reserve object")
        # Always run the frozen stock kernel. A relink may differ in build metadata.
        upstream = hashlib.sha256(bundle.read("result/upstream32.wasm")).hexdigest()
        if upstream + "  upstream32.wasm" not in bundle.read("result/comparison.txt").decode().splitlines():
            raise ValueError("unverified paired upstream digest")
        matches = [entry for entry in bundle.infolist() if entry.filename == "result/kernel32.wasm"]
        if len(matches) != 1 or matches[0].is_dir() or not 8 <= matches[0].file_size <= MAX_KERNEL:
            raise ValueError("expected exactly one bounded result/kernel32.wasm")
        with bundle.open(matches[0]) as kernel_file:
            kernel = kernel_file.read(MAX_KERNEL + 1)
        if len(kernel) != matches[0].file_size or not kernel.startswith(b"\0asm\x01\0\0\0"):
            raise ValueError("invalid kernel32 WebAssembly module")
        if hashlib.sha256(kernel).hexdigest() != manifest["artifacts"]["kernel32.wasm"]["sha256"]:
            raise ValueError("mismatched kernel digest")

    output = Path("playground/dist/drain.wasm")
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(kernel)
    print(json.dumps({"repository": REPOSITORY, "workflow": WORKFLOW, "run": run,
                      "branch": branch, "head_sha": sha, "artifact_id": artifact_id,
                      "artifact_digest": digest, "kernel_sha256": hashlib.sha256(kernel).hexdigest(),
                      "paired_upstream": upstream, "output": str(output)}, sort_keys=True))


if __name__ == "__main__":
    import_drain()
