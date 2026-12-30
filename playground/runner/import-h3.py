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
    "branch": "codex/h3-warm-admission",
    "event": "workflow_dispatch",
    "run": 52690636350,
    "head": "00e9e4f1a81d3cdcbbae46a5404069b8e8638c23",
    "build": "00e9e4f1a81d3cdcbbae46a5404069b8e8638c23",
    "artifact": 18216437221,
    "prefix": "experimental-linux-cir",
    "archive_bytes": 13424207,
    "wasm_sha": "0770315b5e28130ab5bde653be9e777782649e5094954e696f59d920c0f85302",
    "archive_sha": "230f96211dc013501944503162a8158a466cfacf890c69a45aabd7418b520c12"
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


def kernel_candidate_pin():
    # Separate from the compiler pin: the candidate must be a direct child
    # of the baseline kernel revision, built by the same producer.
    pin = json.loads(Path(__file__).with_name("h3-kernel-candidate.json").read_text())
    if not isinstance(pin, dict):
        raise ValueError("invalid candidate kernel pin")
    for key in ("repo", "repo_id", "workflow", "prefix", "event"):
        if pin.get(key) != KERNEL[key]:
            raise ValueError(f"unexpected candidate kernel {key}")
    for key in ("head", "build"):
        if not isinstance(pin.get(key), str) or not re.fullmatch(r"[0-9a-f]{40}", pin[key]):
            raise ValueError(f"invalid candidate kernel {key}")
    for key in ("wasm_sha", "archive_sha"):
        if not isinstance(pin.get(key), str) or not re.fullmatch(r"[0-9a-f]{64}", pin[key]):
            raise ValueError(f"invalid candidate kernel {key}")
    for key in ("run", "artifact", "archive_bytes"):
        if type(pin.get(key)) is not int or pin[key] <= 0:
            raise ValueError(f"invalid candidate kernel {key}")
    if not (isinstance(pin.get("branch"), str) and pin["branch"]
            and pin["head"] == pin["build"] != KERNEL["build"]
            and pin["run"] != KERNEL["run"] and pin["artifact"] != KERNEL["artifact"]
            and pin["wasm_sha"] != KERNEL["wasm_sha"]):
        raise ValueError("candidate kernel must be distinct")
    return pin


def load_kernel(pin, parent):
    with open_pinned(pin, parent) as bundle:
        manifest = json.loads(member(bundle, "result/manifest.json", drain.MAX_METADATA))
        kernel = wasm(bundle, "result/kernel32.wasm")
    # Both kernels must use the same pinned compiler inputs at build time.
    # The browser separately loads the same AP compiler for both arms.
    if not (manifest.get("schema") == "track-b-abi10-formal-bundle-v1"
            and manifest.get("kernel_cpus") == 1 and manifest.get("wafex_int_commit") == COMPILER["build"]
            and manifest.get("compiler_wasm_sha256") == COMPILER["wasm_sha"]
            and manifest["artifacts"]["kernel32.wasm"]["path"] == "kernel32.wasm"
            and manifest["artifacts"]["kernel32.wasm"]["sha256"] == sha(kernel) == pin["wasm_sha"]):
        raise ValueError("kernel manifest does not match the pinned compiler pair")
    return kernel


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


def import_h3():
    out = Path("playground/dist")
    kernel_out = out / "h3-kernel.wasm"
    compiler_out = out / "h3-compiler.wasm"
    candidate_out = out / "h3-candidate-compiler.wasm"
    pins_out = out / "h3-compiler-pins.json"
    kernel_candidate_out = out / "h3-candidate-kernel.wasm"
    kernel_pins_out = out / "h3-kernel-pins.json"
    # A failed import must not leave a stale pair looking current.
    for path in (kernel_out, compiler_out, candidate_out, pins_out,
                 kernel_candidate_out, kernel_pins_out):
        path.unlink(missing_ok=True)
    if not os.environ.get("GH_TOKEN"):
        raise ValueError("GH_TOKEN is required")
    candidate_pin_data = candidate_pin()

    kernel = load_kernel(KERNEL, "74db8ae4e72ea6973882a56c2f0e8d6b47a48429")
    kernel_candidate = None
    kernel_candidate_data = None
    if os.environ.get("H3_KERNEL_AB") == "1":
        kernel_candidate_data = kernel_candidate_pin()
        kernel_candidate = load_kernel(kernel_candidate_data, KERNEL["build"])

    compiler = load_compiler(COMPILER, "c899e364e5cffd8345d21d785bc48e699c751f3c")
    candidate = load_compiler(candidate_pin_data, "6b23ac513b0ab55924c264c708745bef0d96d4a3")
    pins = {"original": sha(compiler), "candidate": sha(candidate)}
    if pins["original"] == pins["candidate"]:
        raise ValueError("compiler artifacts are identical")

    out.mkdir(parents=True, exist_ok=True)
    kernel_out.write_bytes(kernel)
    compiler_out.write_bytes(compiler)
    candidate_out.write_bytes(candidate)
    pins_out.write_text(json.dumps(pins, sort_keys=True) + chr(10))
    if kernel_candidate is not None:
        kernel_candidate_out.write_bytes(kernel_candidate)
        kernel_pins_out.write_text(json.dumps(
            {"original": sha(kernel), "candidate": sha(kernel_candidate)}, sort_keys=True) + chr(10))
        print(json.dumps({"kernel_run": kernel_candidate_data["run"],
                          "kernel_build": kernel_candidate_data["build"],
                          "original_kernel_sha256": sha(kernel),
                          "candidate_kernel_sha256": sha(kernel_candidate)}, sort_keys=True))
    print(json.dumps({"kernel_run": KERNEL["run"], "kernel_build": KERNEL["build"],
                      "compiler_run": COMPILER["run"], "compiler_build": COMPILER["build"],
                      "candidate_run": candidate_pin_data["run"],
                      "candidate_build": candidate_pin_data["build"],
                      "kernel_sha256": sha(kernel), "original_compiler_sha256": pins["original"],
                      "compiler_sha256": pins["original"],
                      "candidate_sha256": pins["candidate"], "kernel": str(kernel_out),
                      "compiler": str(compiler_out), "candidate": str(candidate_out)}, sort_keys=True))


if __name__ == "__main__":
    import_h3()
