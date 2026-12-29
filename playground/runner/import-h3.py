# SPDX-License-Identifier: MIT
"""Import the exact memory32 kernel and compiler paired by the H3 CI build.

Run from the wasys root with GH_TOKEN. The values below come from
kwfex 31371bfc:scripts/hybrid/prepare-inputs.sh and the two successful runs.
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

# CI run head differs from the synthetic PR merge used to name artifacts.
KERNEL = {
    "repo": "wasys-dev/kwfex",
    "repo_id": 1513618541,
    "workflow": ".github/workflows/hybrid.yml",
    "branch": "codex/h3-scope-promotion",
    "event": "workflow_dispatch",
    "run": 52604047923,
    "head": "a862ee6cece4c237b600489509f46406ef06de72",
    "build": "a862ee6cece4c237b600489509f46406ef06de72",
    "artifact": 18180674341,
    "prefix": "experimental-linux-cir",
    "archive_bytes": 13170179,
    "wasm_sha": "cfdebfc7e528c33b62e22d745233bad4d17538f93b284fa84d568336266c83d1",
    "archive_sha": "bc82cf29ad304838a7b14e693f8225160a70da5777c57837b8d51b96107b176f"
}
COMPILER = {
    "repo": "wasys-dev/wafex",
    "repo_id": 1457269669,
    "workflow": ".github/workflows/ci.yml",
    "branch": "codex/h3-scope-promotion",
    "run": 52600622511,
    "head": "c90e2c2e0c89d593677d32617c40ed8172d45add",
    "build": "c90e2c2e0c89d593677d32617c40ed8172d45add",
    "artifact": 18179786525,
    "prefix": "experimental-cir",
    "archive_bytes": 1935661,
    "archive_sha": "2be65cafdabe2ede612e8ed7eade3b02fcd9819e3bc3ce8a691a691ce19e74d3",
    "wasm_sha": "91d5271d51f06cf85ad8b93484e363d4629395849b62ed5881e5cf3eb1bc37fa",
    "event": "workflow_dispatch"
}


# The candidate adds portable CIR and JIT entry binding. Keep validating the original
# kernel/CPU manifest separately, and record all three identities in the log.
RELOC_EXPORTER = {
    "repo": "wasys-dev/wafex", "repo_id": 1457269669,
    "workflow": ".github/workflows/ci.yml", "branch": "codex/h3-early-prefix",
    "event": "workflow_dispatch", "run": 52585961557,
    "head": "e0148792b0355f0a2c56e7a5facae0c4e7b01ae7",
    "build": "e0148792b0355f0a2c56e7a5facae0c4e7b01ae7",
    "prefix": "experimental-cir",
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

    # Confirm the artifact build is the merge of this run's PR head.
    commit = json.loads(subprocess.check_output(
        ["gh", "api", f"repos/{pin['repo']}/git/commits/{pin['build']}",
         "--jq", "{sha, parents: [.parents[].sha]}"], stderr=subprocess.DEVNULL))
    parents = commit.get("parents", [])
    if pin is RELOC_EXPORTER:
        if commit.get("sha") != pin["head"] or parents != ["7f617786430e12a7660d5ff07983084488366697"]:
            raise ValueError("unexpected isolated compiler revision")
    elif pin is KERNEL:
        if commit.get("sha") != pin["head"] or parents != ["747f807bc9aa2a15a12388cadebf5278fcc7fc5a"]:
            raise ValueError("unexpected kernel revision")
    elif pin is not COMPILER or commit.get("sha") != pin["head"] or parents != ["c5d597786657a3972894bcfe6bbc6d879bbd95ca"]:
        raise ValueError("unexpected compiler revision")

    pages = json.loads(drain.api(f"runs/{pin['run']}/artifacts?per_page=100",
                                 drain.MAX_METADATA, paginate=True))
    matches = [a for page in pages for a in page["artifacts"]
               if a.get("name") == f"{pin['prefix']}-{pin['build']}"]
    if len(matches) != 1:
        raise ValueError(f"missing or ambiguous artifact for {pin['repo']}")
    a = matches[0]
    if pin is RELOC_EXPORTER:
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", a.get("digest", "")):
            raise ValueError("missing artifact digest for the exporter")
        pin = {**pin, "artifact": a["id"], "archive_bytes": a["size_in_bytes"],
               "archive_sha": a["digest"][7:]}
        print("H3_CANDIDATE", json.dumps(pin, sort_keys=True))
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

    with open_pinned(RELOC_EXPORTER) as bundle:
        fixed = wasm(bundle, "cir-compiler.wasm")
    if sha(fixed) == sha(compiler):
        raise ValueError("unexpected alternate compiler SHA-256")
    print("H3_EXPORTER_ONLY", RELOC_EXPORTER["head"], sha(fixed))
    out.mkdir(parents=True, exist_ok=True)
    kernel_out.write_bytes(kernel)
    compiler_out.write_bytes(fixed)
    print(json.dumps({"kernel_run": KERNEL["run"], "kernel_build": KERNEL["build"],
                      "compiler_run": COMPILER["run"], "compiler_build": COMPILER["build"],
                      "kernel_sha256": sha(kernel), "original_compiler_sha256": sha(compiler), "compiler_sha256": sha(fixed),
                      "kernel": str(kernel_out), "compiler": str(compiler_out)}, sort_keys=True))


if __name__ == "__main__":
    import_h3()
