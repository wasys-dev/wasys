# SPDX-License-Identifier: MIT
"""Import the exact memory32 kernel and compiler paired by the H3 CI build.

Run from the wasys root with GH_TOKEN. The values below come from
kwfex scripts/hybrid/prepare-inputs.sh and the two successful runs.
To update the pair, update both pins and the compiler's wasm_sha together.
"""

import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import subprocess
import zipfile

spec = importlib.util.spec_from_file_location(
    "drain_artifacts", Path(__file__).with_name("import-drain.py"))
drain = importlib.util.module_from_spec(spec)
spec.loader.exec_module(drain)

# Both artifacts were produced by workflow_dispatch on pinned heads.
KERNEL = {
    "repo": "wasys-dev/kwfex",
    "repo_id": 1513618541,
    "workflow": ".github/workflows/hybrid.yml",
    "branch": "codex/h3-retired-work",
    "event": "workflow_dispatch",
    "run": 52632938006,
    "head": "b6dc014991e3243a15ea142981228ac3f7609194",
    "build": "b6dc014991e3243a15ea142981228ac3f7609194",
    "artifact": 18193525785,
    "prefix": "experimental-linux-cir",
    "archive_bytes": 13416443,
    "wasm_sha": "f2aefcabf00a1ca06fa90242db6a3a61352913651146e47966355fa8fa455f6c",
    "archive_sha": "00842d87cb20c5048102526b4b91b994fced98df7e04b6538212969037af38ad"
}
COMPILER = {
    "repo": "wasys-dev/wafex",
    "repo_id": 1457269669,
    "workflow": ".github/workflows/ci.yml",
    "branch": "codex/h3-frame-w544",
    "run": 52625553116,
    "head": "5d23da46575daa8d1350cb2557c15120eb035750",
    "build": "5d23da46575daa8d1350cb2557c15120eb035750",
    "artifact": 18189312787,
    "prefix": "experimental-cir",
    "archive_bytes": 1950310,
    "archive_sha": "63834832b6571dedee532bc6772d7b054b8bdd9f84505c5ffe8215bbf6116b2e",
    "wasm_sha": "0e081a44e6d630b5405e643c172d54c64a96c699dbceb064023ff53e9647df66",
    "event": "workflow_dispatch"
}


def open_pinned(pin):
    # Reuse the bounded GitHub API reader from import-drain.py.
    drain.REPOSITORY = pin["repo"]
    info = json.loads(drain.api(f"runs/{pin['run']}", drain.MAX_METADATA))
    if not (info.get("id") == pin["run"] and info.get("run_attempt") == 1
            and info.get("head_sha") == pin["head"] and info.get("head_branch") == pin["branch"]
            and info.get("event") == pin.get("event","pull_request") and info.get("path") == pin["workflow"]
            and info.get("status") == "completed" and info.get("conclusion") == "success"
            and (info.get("repository") or {}).get("full_name") == pin["repo"]
            and (info.get("head_repository") or {}).get("full_name") == pin["repo"]
            and (info.get("repository") or {}).get("id") == pin["repo_id"]
            and (info.get("head_repository") or {}).get("id") == pin["repo_id"]):
        raise ValueError(f"unexpected CI run metadata for {pin['repo']}")

    # Check both dispatch heads and their exact parents.
    commit = json.loads(subprocess.check_output(
        ["gh", "api", f"repos/{pin['repo']}/git/commits/{pin['build']}",
         "--jq", "{sha, parents: [.parents[].sha]}"], stderr=subprocess.DEVNULL))
    parents = commit.get("parents", [])
    if pin is KERNEL:
        if commit.get("sha") != pin["head"] or parents != ["5326a8499fa02597ad8758724da61ef7ffbce9f6"]:
            raise ValueError("unexpected kernel revision")
    elif pin is not COMPILER or commit.get("sha") != pin["head"] or parents != ["c899e364e5cffd8345d21d785bc48e699c751f3c"]:
        raise ValueError("unexpected compiler revision")

    pages = json.loads(drain.api(f"runs/{pin['run']}/artifacts?per_page=100",
                                 drain.MAX_METADATA, paginate=True))
    matches = [a for page in pages for a in page["artifacts"]
               if a.get("name") == f"{pin['prefix']}-{pin['build']}"]
    if len(matches) != 1:
        raise ValueError(f"missing or ambiguous artifact for {pin['repo']}")
    a = matches[0]
    src = a.get("workflow_run") or {}
    if not (a.get("id") == pin["artifact"] and a.get("expired") is False
            and a.get("size_in_bytes") == pin["archive_bytes"] <= drain.MAX_ARCHIVE
            and a.get("digest") == "sha256:" + pin["archive_sha"]
            and src.get("id") == pin["run"] and src.get("head_sha") == pin["head"]
            and src.get("head_branch") == pin["branch"]
            and src.get("repository_id") == pin["repo_id"]
            and src.get("head_repository_id") == pin["repo_id"]):
        raise ValueError(f"unexpected artifact metadata for {pin['repo']}")
    archive = drain.api(f"artifacts/{pin['artifact']}/zip", pin["archive_bytes"])
    if len(archive) != pin["archive_bytes"] or hashlib.sha256(archive).hexdigest() != pin["archive_sha"]:
        raise ValueError(f"artifact size or SHA-256 mismatch for {pin['repo']}")
    return zipfile.ZipFile(io.BytesIO(archive))


def member(bundle, name, limit):
    matches = [entry for entry in bundle.infolist() if entry.filename == name]
    if len(matches) != 1 or matches[0].is_dir() or not 0 < matches[0].file_size <= limit:
        raise ValueError(f"missing or oversized {name}")
    with bundle.open(matches[0]) as f:
        data = f.read(limit + 1)
    if len(data) != matches[0].file_size:
        raise ValueError(f"invalid size for {name}")
    return data


def wasm(bundle, name):
    data = member(bundle, name, drain.MAX_KERNEL)
    if not data.startswith(b"\0asm\x01\0\0\0"):
        raise ValueError(f"invalid Wasm header: {name}")
    return data


def sha(data):
    return hashlib.sha256(data).hexdigest()


def import_h3():
    out = Path("playground/dist")
    kernel_out, compiler_out = out / "h3-kernel.wasm", out / "h3-compiler.wasm"
    # A failed import must not leave a stale pair looking current.
    kernel_out.unlink(missing_ok=True)
    compiler_out.unlink(missing_ok=True)
    if not os.environ.get("GH_TOKEN"):
        raise ValueError("GH_TOKEN is required")

    with open_pinned(KERNEL) as bundle:
        manifest = json.loads(member(bundle, "result/manifest.json", drain.MAX_METADATA))
        kernel = wasm(bundle, "result/kernel32.wasm")
    if not (manifest.get("schema") == "track-b-abi10-formal-bundle-v1"
            and manifest.get("kernel_cpus") == 1 and manifest.get("wafex_int_commit") == COMPILER["build"]
            and manifest.get("compiler_wasm_sha256") == COMPILER["wasm_sha"]
            and manifest["artifacts"]["kernel32.wasm"]["path"] == "kernel32.wasm"
            and manifest["artifacts"]["kernel32.wasm"]["sha256"] == sha(kernel) == KERNEL["wasm_sha"]):
        raise ValueError("kernel manifest does not match the pinned compiler pair")

    with open_pinned(COMPILER) as bundle:
        compiler = wasm(bundle, "cir-compiler.wasm")
        cap = member(bundle, "cir-linux/sidecar_cap.txt", 32)
        revision = member(bundle, "cir-linux/revision.txt", 64)
    if cap.strip() != b"32768" or revision.strip() != COMPILER["build"].encode():
        raise ValueError("unexpected paired sidecar capacity or revision")
    if sha(compiler) != COMPILER["wasm_sha"]:
        raise ValueError("paired compiler SHA-256 mismatch")

    out.mkdir(parents=True, exist_ok=True)
    kernel_out.write_bytes(kernel)
    compiler_out.write_bytes(compiler)
    print(json.dumps({"kernel_run": KERNEL["run"], "kernel_build": KERNEL["build"],
                      "compiler_run": COMPILER["run"], "compiler_build": COMPILER["build"],
                      "kernel_sha256": sha(kernel), "original_compiler_sha256": sha(compiler), "compiler_sha256": sha(compiler),
                      "kernel": str(kernel_out), "compiler": str(compiler_out)}, sort_keys=True))


if __name__ == "__main__":
    import_h3()
