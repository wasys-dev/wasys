# SPDX-License-Identifier: MIT
"""Use only a pinned cold-IR build in the disposable development consumer."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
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
            and info["head_sha"] == "e18cf54311e61c492a3b6bc976b8fa633dc0f755"
            and info["path"] == ".github/workflows/hybrid.yml"
            and info["conclusion"] == "success"
            and info["head_repository"]["full_name"] == "wasys-dev/kwfex"):
        raise ValueError("not the expected successful CIR trial build")
    rev = "3460a4ceea1da9a803f02f170238e148886f0d43"
    assets = json.loads(api(f"runs/{run}/artifacts"))["artifacts"]
    artifact, = [a for a in assets if a["name"] == f"experimental-linux-cir-{rev}" and not a["expired"]]
    archive = api(f"artifacts/{artifact['id']}/zip")
    if "sha256:" + digest(archive) != artifact["digest"] or digest(archive) != "971756e1eac9f0c3c296969bc678d1a87d27e6bb0fb9e5dfd9c631d703452486":
        raise ValueError("kernel artifact digest mismatch")
    root = Path("development")
    root.mkdir()
    with zipfile.ZipFile(io.BytesIO(archive)) as z:
        manifest = json.loads(z.read("result/manifest.json"))
        compiler, fex = z.read("wafex-ci-external/revisions.txt").decode().splitlines()
        if compiler != "1a2875c406abd78e403be989f72cde06fc5d9044" or fex != "d53d985827bc07ebd995d61b30ab57377ffb419c":
            raise ValueError("bad cold compiler pair")
        if (manifest["schema"] != "track-b-abi10-formal-bundle-v1"
                or manifest["wafex_int_commit"] != compiler or manifest["kernel_cpus"] != 1
                or not all(re.fullmatch("[a-f0-9]{40}", s) for s in (compiler, fex, rev))):
            raise ValueError("unexpected hybrid ABI or compiler")
        stock = z.read("result/upstream32.wasm")
        hashes = {"upstream32.wasm":digest(stock)}
        if (hashes["upstream32.wasm"] + "  upstream32.wasm") not in z.read("result/comparison.txt").decode().splitlines():
            raise ValueError("upstream control mismatch")
        (root / "upstream32.wasm").write_bytes(stock)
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
                  hashes=hashes, upstream="81da182fb05da2259df2f1fc886f75b24cbddd40")
    print(json.dumps(record))
    (root / "build.json").write_text(json.dumps(record, indent=2) + "\n")


if __name__ == "__main__":
    fetch()
