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
    "branch": "codex/h3-resident-entry",
    "event": "workflow_dispatch",
    "run": 52658735658,
    "head": "bf9df5343aadae9d7ceae8f98da6e53ea47840ed",
    "build": "bf9df5343aadae9d7ceae8f98da6e53ea47840ed",
    "artifact": 18204150388,
    "prefix": "experimental-linux-cir",
    "archive_bytes": 13420547,
    "wasm_sha": "d5816b38aa1a8c25fd7f2dbc1a8823ebcb84397cd8b39eff2bc0628f93c2a4d8",
    "archive_sha": "f7996a7bda4c387a59caace732ed2ca21bfaf2dc1fd95ae6a15b98050b680b84"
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


def open_pinned(pin, parent):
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

    # Every artifact must come from the exact pinned commit and expected parent.
    commit = json.loads(subprocess.check_output(
        ["gh", "api", f"repos/{pin['repo']}/git/commits/{pin['build']}",
         "--jq", "{sha, parents: [.parents[].sha]}"], stderr=subprocess.DEVNULL))
    if (commit.get("sha") != pin["head"] or pin["head"] != pin["build"]
            or commit.get("parents") != [parent]):
        raise ValueError(f"unexpected revision for {pin['repo']}")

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


def candidate_pin():
    path = Path(__file__).with_name("h3-candidate.json")
    pin = json.loads(path.read_text())
    if not isinstance(pin, dict):
        raise ValueError("invalid candidate pin")
    # The candidate must use the same producer and artifact format as the
    # original. Its exact parent is the fixed-member compiler under test.
    for key in ("repo", "repo_id", "workflow", "prefix", "event"):
        if pin.get(key) != COMPILER[key]:
            raise ValueError(f"unexpected candidate {key}")
    for key in ("head", "build"):
        if not isinstance(pin.get(key), str) or not re.fullmatch(r"[0-9a-f]{40}", pin[key]):
            raise ValueError(f"invalid candidate {key}")
    for key in ("wasm_sha", "archive_sha"):
        if not isinstance(pin.get(key), str) or not re.fullmatch(r"[0-9a-f]{64}", pin[key]):
            raise ValueError(f"invalid candidate {key}")
    for key in ("run", "artifact", "archive_bytes"):
        if type(pin.get(key)) is not int or pin[key] <= 0:
            raise ValueError(f"invalid candidate {key}")
    if not (isinstance(pin.get("branch"), str) and pin["branch"]
            and pin["head"] == pin["build"] != COMPILER["build"]
            and pin["run"] != COMPILER["run"] and pin["artifact"] != COMPILER["artifact"]
            and pin["wasm_sha"] != COMPILER["wasm_sha"]):
        raise ValueError("candidate must be a distinct compiler artifact")
    return pin


def load_compiler(pin, parent):
    with open_pinned(pin, parent) as bundle:
        compiler = wasm(bundle, "cir-compiler.wasm")
        cap = member(bundle, "cir-linux/sidecar_cap.txt", 32)
        revision = member(bundle, "cir-linux/revision.txt", 64)
    if cap.strip() != b"32768" or revision.strip() != pin["build"].encode():
        raise ValueError("unexpected compiler sidecar capacity or revision")
    if sha(compiler) != pin["wasm_sha"]:
        raise ValueError("compiler SHA-256 mismatch")
    return compiler


# Keep the exact kernel build provenance separate from the A/B control.
ALIGNED_CONTROL = {
    "repo": "wasys-dev/wafex",
    "repo_id": 1457269669,
    "workflow": ".github/workflows/ci.yml",
    "event": "workflow_dispatch",
    "prefix": "experimental-cir",
    "branch": "codex/h3-aligned-origin",
    "head": "7636892659152ceb92e6088cb5835d260653b926",
    "build": "7636892659152ceb92e6088cb5835d260653b926",
    "run": 52661082598,
    "artifact": 18203418233,
    "archive_bytes": 1951190,
    "archive_sha": "4adfd58a38f7f8a781dec7da905c19be5bcd383460d1118f772a9568f2efa4f9",
    "wasm_sha": "90b5ac4d1b8a38857d602160da4adb0b1f0343011f2b83fa788d97f770202e6c"
}


def import_h3():
    out = Path("playground/dist")
    kernel_out = out / "h3-kernel.wasm"
    compiler_out = out / "h3-compiler.wasm"
    candidate_out = out / "h3-candidate-compiler.wasm"
    pins_out = out / "h3-compiler-pins.json"
    # A failed import must not leave a stale pair looking current.
    for path in (kernel_out, compiler_out, candidate_out, pins_out):
        path.unlink(missing_ok=True)
    if not os.environ.get("GH_TOKEN"):
        raise ValueError("GH_TOKEN is required")
    candidate_pin_data = candidate_pin()

    with open_pinned(KERNEL, "5326a8499fa02597ad8758724da61ef7ffbce9f6") as bundle:
        manifest = json.loads(member(bundle, "result/manifest.json", drain.MAX_METADATA))
        kernel = wasm(bundle, "result/kernel32.wasm")
    if not (manifest.get("schema") == "track-b-abi10-formal-bundle-v1"
            and manifest.get("kernel_cpus") == 1 and manifest.get("wafex_int_commit") == COMPILER["build"]
            and manifest.get("compiler_wasm_sha256") == COMPILER["wasm_sha"]
            and manifest["artifacts"]["kernel32.wasm"]["path"] == "kernel32.wasm"
            and manifest["artifacts"]["kernel32.wasm"]["sha256"] == sha(kernel) == KERNEL["wasm_sha"]):
        raise ValueError("kernel manifest does not match the pinned compiler pair")

    compiler = load_compiler(ALIGNED_CONTROL, "6b23ac513b0ab55924c264c708745bef0d96d4a3")
    candidate = load_compiler(candidate_pin_data, "7636892659152ceb92e6088cb5835d260653b926")
    pins = {"original": sha(compiler), "candidate": sha(candidate)}
    if pins["original"] == pins["candidate"]:
        raise ValueError("compiler artifacts are identical")

    out.mkdir(parents=True, exist_ok=True)
    kernel_out.write_bytes(kernel)
    compiler_out.write_bytes(compiler)
    candidate_out.write_bytes(candidate)
    pins_out.write_text(json.dumps(pins, sort_keys=True) + chr(10))
    print(json.dumps({"kernel_run": KERNEL["run"], "kernel_build": KERNEL["build"],
                      "compiler_run": ALIGNED_CONTROL["run"], "compiler_build": ALIGNED_CONTROL["build"],
                      "candidate_run": candidate_pin_data["run"],
                      "candidate_build": candidate_pin_data["build"],
                      "kernel_sha256": sha(kernel), "original_compiler_sha256": pins["original"],
                      "compiler_sha256": pins["original"],
                      "candidate_sha256": pins["candidate"], "kernel": str(kernel_out),
                      "compiler": str(compiler_out), "candidate": str(candidate_out)}, sort_keys=True))


if __name__ == "__main__":
    import_h3()
