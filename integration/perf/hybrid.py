# SPDX-License-Identifier: MIT
"""Pair a main-branch kernel build and its compiler with a disposable SDK."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import zipfile


def api(path):
    return subprocess.check_output(["gh", "api", "repos/wasys-dev/kwfex/actions/" + path])


def digest(data):
    return hashlib.sha256(data).hexdigest()


def fetch():
    run = os.environ["BUILD_RUN"]
    if not re.fullmatch("[1-9][0-9]*", run):
        raise ValueError("expected a workflow run number")
    info = json.loads(api("runs/" + run))
    if not (info["event"] == "workflow_dispatch" and info["head_branch"] == "main"
            and info["path"] == ".github/workflows/hybrid.yml"
            and info["conclusion"] == "success"
            and info["head_repository"]["full_name"] == "wasys-dev/kwfex"):
        raise ValueError("not a successful main hybrid build")
    rev = info["head_sha"]
    assets = json.loads(api(f"runs/{run}/artifacts"))["artifacts"]
    artifact, = [a for a in assets if a["name"] == f"hybrid-linux-{rev}" and not a["expired"]]
    archive = api(f"artifacts/{artifact['id']}/zip")
    if "sha256:" + digest(archive) != artifact["digest"]:
        raise ValueError("kernel artifact digest mismatch")
    root = Path("development")
    root.mkdir()
    with zipfile.ZipFile(io.BytesIO(archive)) as z:
        manifest = json.loads(z.read("result/manifest.json"))
        compiler, fex = z.read("wafex-ci-external/revisions.txt").decode().splitlines()
        if (manifest["schema"] != "track-b-abi10-formal-bundle-v1"
                or manifest["wafex_int_commit"] != compiler or manifest["kernel_cpus"] != 1
                or not all(re.fullmatch("[a-f0-9]{40}", s) for s in (compiler, fex, rev))):
            raise ValueError("unexpected hybrid ABI or compiler")
        hashes = {}
        for file in ("kernel32.wasm", "kernel.wasm", "compiler.wasm"):
            if file == "compiler.wasm":
                data = z.read("wafex-ci-external/" + file)
                expected = manifest["compiler_wasm_sha256"]
            else:
                data = z.read("result/" + file)
                expected = manifest["artifacts"][file]["sha256"]
            if digest(data) != expected:
                raise ValueError(f"bad {file}")
            hashes[file] = expected
            if file != "kernel.wasm":
                (root / file).write_bytes(data)
    record = dict(run=run, kwfex=rev, wafex=compiler, fex=fex, archive=artifact["digest"],
                  hashes=hashes, executed="kernel32.wasm")
    print(json.dumps(record))
    (root / "build.json").write_text(json.dumps(record, indent=2) + "\n")


def stage():
    root = Path("development")
    hashes = json.loads((root / "build.json").read_text())["hashes"]
    backend = Path("consumer/node_modules/@wasys-dev/unkernel/dist/core/wasys-backend.js")
    if not backend.resolve().is_relative_to(Path("consumer").resolve()):
        raise ValueError("expected standalone npm install")
    content = backend.read_text()
    baseline = {file: sha for sha, file in
                (line.split() for line in Path("integration/runtime.sha256").read_text().splitlines())}
    replacements = {}
    for file in ("kernel32.wasm", "compiler.wasm"):
        destination = Path("runtime") / file
        old = digest(destination.read_bytes())
        data = (root / file).read_bytes()
        if old != baseline[file] or content.count(old) != 1 or digest(data) != hashes[file]:
            raise ValueError("bad runtime or unexpected SDK pin")
        content = content.replace(old, hashes[file])
        replacements[destination] = data
    for destination, data in replacements.items():
        destination.write_bytes(data)
    backend.write_text(content)


if __name__ == "__main__":
    {"fetch": fetch, "stage": stage}[sys.argv[1]]()
