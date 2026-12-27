# SPDX-License-Identifier: MIT
"""Use only a pinned cold-IR build in the disposable development consumer."""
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
    if not (info["event"] == "pull_request" and info["head_branch"] == "codex/rc-cir-linux"
            and info["head_sha"] == "6fb02256b7ebd5f6c4a6384fcbeecec67b43a0fa"
            and info["path"] == ".github/workflows/hybrid.yml"
            and info["conclusion"] == "success"
            and info["head_repository"]["full_name"] == "wasys-dev/kwfex"):
        raise ValueError("not the expected successful CIR trial build")
    rev = "f73b15eee9a5387810f6c7b84bc5a8ccee78d9ed"
    assets = json.loads(api(f"runs/{run}/artifacts"))["artifacts"]
    artifact, = [a for a in assets if a["name"] == f"experimental-linux-cir-{rev}" and not a["expired"]]
    archive = api(f"artifacts/{artifact['id']}/zip")
    if "sha256:" + digest(archive) != artifact["digest"] or digest(archive) != "edd544ea11050f237629136d04bbce37039695bdcf166b53259cc0ecb1979cf2":
        raise ValueError("kernel artifact digest mismatch")
    root = Path("development")
    root.mkdir()
    with zipfile.ZipFile(io.BytesIO(archive)) as z:
        manifest = json.loads(z.read("result/manifest.json"))
        compiler, fex = z.read("wafex-ci-external/revisions.txt").decode().splitlines()
        if compiler != "4d4d3f7f5146b2b92225b6e1bf7b6b269bbf5794" or fex != "d0166e59a83c91f468684f369daaa6bf21104243":
            raise ValueError("bad cold compiler pair")
        (root / "snapshot-compiler.mjs").write_bytes(z.read("wafex-ci-external/cir-linux/snapshot-compiler.mjs"))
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
