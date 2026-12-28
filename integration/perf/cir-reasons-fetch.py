#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Fetch pinned experimental kernel and Pre-RA-only compiler for CI."""
import hashlib
import io
import json
from pathlib import Path
import subprocess
import zipfile

KERNEL = ("wasys-dev/kwfex", 52223951250, "4a77d5b26460db3bad7fe06f2890faa0cf47397a",
          18021543879, "a4294ca5e21b1e895176bb6a29380eaf3c291af872d8782270ae2f2e22251cf0")
COMPILER = ("wasys-dev/wafex", 52223936038, "7ac76461e05ac085a8544e4a82dfca322d612613",
            18020843236, "3ec202eeb5d566d9e7c5e826a51aaeb20f6cea65d1d2120ed377a97f6b3628b3")
OLD = ("wasys-dev/wafex", None, None, 18007915656,
       "1876df3dc4c7a26e1e7730809a9036b41ae4b955778d3e177c52d621da6c7343")
MERGE = "0cd058b475c9ffd05af21548be54b2a86f93ded4"
OLD_REV = "1a2875c406abd78e403be989f72cde06fc5d9044"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def api(path):
    return subprocess.check_output(["gh", "api", path])


def archive(pin, branch, event, workflow, name):
    repo, run, head, ident, digest = pin
    info = json.loads(api(f"repos/{repo}/actions/runs/{run}"))
    if not (info["head_sha"] == head and info["head_branch"] == branch and
            info["event"] == event and info["path"] == workflow and
            info["conclusion"] == "success" and info["head_repository"]["full_name"] == repo):
        raise ValueError("unexpected workflow")
    artifacts = json.loads(api(f"repos/{repo}/actions/runs/{run}/artifacts?per_page=100"))["artifacts"]
    item, = [x for x in artifacts if x["id"] == ident and x["name"] == name and not x["expired"]]
    if item["digest"] != "sha256:" + digest:
        raise ValueError("unexpected artifact digest")
    return checked_archive(repo, ident, digest)


def checked_archive(repo, ident, digest):
    raw = api(f"repos/{repo}/actions/artifacts/{ident}/zip")
    if sha(raw) != digest:
        raise ValueError("archive digest mismatch")
    return zipfile.ZipFile(io.BytesIO(raw))


def main():
    kz = archive(KERNEL, "codex/cir-reason-diagnostics", "workflow_dispatch",
                 ".github/workflows/hybrid.yml", "experimental-linux-cir-" + KERNEL[2])
    cz = archive(COMPILER, "codex/z2-prera-cir3-e2e-integration", "pull_request",
                 ".github/workflows/ci.yml", "experimental-cir-" + MERGE)
    old = checked_archive(OLD[0], OLD[3], OLD[4])
    # The newer compiler is compatible with the kernel only with exactly the
    # same interpreter, dispatch, adapter and ABI headers as its build input.
    for name in ("cold.o", "dispatch.o", "codecache_adapter.o",
                 "Dispatcher/WafexCirSidecar.h", "Interpreter/ColdIR2BExecute.h",
                 "Runtime/SnapshotFrame.h"):
        if old.read("cir-linux/" + name) != cz.read("cir-linux/" + name):
            raise ValueError("incompatible kernel object: " + name)
    if old.read("cir-linux/revision.txt").decode().strip() != OLD_REV:
        raise ValueError("unexpected old CIR revision")
    if cz.read("cir-linux/revision.txt").decode().strip() != MERGE:
        raise ValueError("unexpected compiler revision")
    manifest = json.loads(kz.read("result/manifest.json"))
    cm = json.loads(cz.read("cir-compiler-manifest.json"))
    if (manifest["schema"] != "track-b-abi10-formal-bundle-v1" or manifest["kernel_cpus"] != 1 or
            manifest["wafex_int_commit"] != OLD_REV or cm["wafex_commit"] != MERGE or
            sha(old.read("cir-compiler.wasm")) != manifest["compiler_wasm_sha256"]):
        raise ValueError("kernel/compiler provenance mismatch")
    root = Path("development")
    root.mkdir()
    hashes = {}
    for name in ("kernel32.wasm", "upstream32.wasm"):
        data = kz.read("result/" + name)
        expected = manifest["artifacts"][name]["sha256"] if name == "kernel32.wasm" else sha(data)
        if sha(data) != expected:
            raise ValueError("kernel digest mismatch")
        if name == "upstream32.wasm" and (expected + "  " + name) not in kz.read("result/comparison.txt").decode().splitlines():
            raise ValueError("upstream digest mismatch")
        hashes[name] = expected
        (root / name).write_bytes(data)
    compiler = cz.read("cir-compiler.wasm")
    if sha(compiler) != cm["cir_compiler_wasm_sha256"]:
        raise ValueError("compiler digest mismatch")
    hashes["compiler.wasm"] = sha(compiler)
    (root / "compiler.wasm").write_bytes(compiler)
    record = {"kernelRun":KERNEL[1], "kernelRevision":KERNEL[2], "compilerRun":COMPILER[1],
              "compilerHead":COMPILER[2], "compilerRevision":MERGE, "hashes":hashes}
    (root / "build.json").write_text(json.dumps(record, indent=2) + "\n")


if __name__ == "__main__":
    main()
