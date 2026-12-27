# SPDX-License-Identifier: MIT
"""Pin two CI-built compilers inside disposable benchmark installs only."""
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import zipfile

FEX = "45d877cb8df69df18ad72e17b7a23f3de78dd9ac"
if (os.environ.get("WASYS_BMI2") == "1" and
        any(os.environ.get(name) == "1" for name in ("WASYS_FP", "WASYS_FP64", "WASYS_DIV64"))):
    raise ValueError("bmi2 cannot be combined with fp, fp64 or div64")
# wafex main before and after the direct-call preflight change.
builds = {
    "base": (52126017584, 17982703931, "ee02eddb775e7171087d6c03644b57d6cab7d2e7",
             "c903f184d8d3338194048ff2ffb190f4d04e852783ce045027943e5aed0d6d61"),
    "candidate": (52128190474, 17982968763, "138bc39b8630de2f45b1b1d79f22149d834f47c3",
                  "61207cab273c6b07bfc3c8bbd2e361e8eb14ba926f34a8fd940ce1a4da3bf8d7"),
}


if os.environ.get("WASYS_FP64") == "1":
    builds = {
        "base": (52138202320, 17986584343, "0df0b0ab7176fdaf0a34ba547d23dd01b940f5fa",
                 "9e72065c62035c2ab7da4ba1c2532bb88054156c69e8cc48112ce41f6f37ef2b"),
        "candidate": (52138919046, 17987038973, "73c9575e3cf6ff8f1f3aa35b991c3eb2f5fb2def",
                      "22810fbc3665cc0efd1716b26c52b34b60c830aea0f2032e48cc8c0b94c2cc11"),
    }
elif os.environ.get("WASYS_FP") == "1":
    # Adjacent main revisions. The production diff is VectorFloatOps.cpp only.
    builds = {
        "base": (52133934006, 17985258024, "00df922e201d12133821d08f877fbd031fc8ac9a",
                 "7ba196d8878acfc8cf042a5b5da82ffc9b7071513d8a4eb845380e586f49c822"),
        "candidate": (52135089451, 17986169252, "e91592b8e120a73627124c69431e84c86791ac77",
                      "4d3e3bc1cf14393d6bf7c625bdb74da49670c75927a430ea7c7dd9a0f3996dd0"),
    }
elif os.environ.get("WASYS_DIV64") == "1":
    # Consecutive main snapshots before and after the redundant-high-half DIV fast path.
    builds = {
        "base": (52144137052, 17989609667, "436fc7b46eb417bbd44e2d7edff35ceb1e3b9297",
                 "e3a305b75c25b7fbfcfbf4388d88aecc17a2a99e1496f06dd72a4036fa232d53"),
        "candidate": (52145580464, 17990083547, "6d280435eb6b195107d7dbbf7ebe5703c20a38af",
                      "1bfa29934db5bb9442f1be5e9fc0c04a0ebb9880112fdd3c8f1f67ebc0220f13"),
    }
elif os.environ.get("WASYS_BMI2") == "1":
    # Compare the original loop against both the contiguous lowering and
    # its sparse-loop follow-up using the same control inputs.
    builds = {
        "base": (52149083117, 17992440397, "0bba95b9d7db91bb350e94b42ef7613659bb4be7",
                 "c3540fa2538f47dc0335c5762787cefeccbcfaf3c3adf91c046db11774d10456"),
        "candidate": (52152525094, 17993004672, "e609358e2d46839ac90c4ed4875cf380f18ef900",
                      "f9629a1fb269041a548cb63772e96d4a4651ae1e4ce621eb22cdeb4ab05543f9"),
    }


def sha(data):
    return hashlib.sha256(data).hexdigest()


def api(path):
    return subprocess.check_output(["gh", "api", "repos/wasys-dev/wafex/actions/" + path])


def download():
    for name, (run, artifact, rev, digest) in builds.items():
        metadata = json.loads(api(f"runs/{run}"))
        if not (metadata["event"] == "push" and metadata["head_branch"] == "main"
                and metadata["head_sha"] == rev and metadata["conclusion"] == "success"
                and metadata["path"] == ".github/workflows/ci.yml"):
            raise ValueError("unexpected compiler build")
        archive = api(f"artifacts/{artifact}/zip")
        if sha(archive) != digest:
            raise ValueError("unexpected compiler archive")
        with zipfile.ZipFile(io.BytesIO(archive)) as z:
            if z.read("revisions.txt").decode().splitlines() != [rev, FEX]:
                raise ValueError("compiler revisions do not match")
            data = z.read("compiler.wasm")
            if f"{sha(data)}  ./compiler.wasm" not in z.read("SHA256SUMS").decode().splitlines():
                raise ValueError("compiler digest missing from verified archive")
        Path(f"{name}.wasm").write_bytes(data)
        print(name, rev, sha(data))


def stage():
    original = sha(Path("runtime/compiler.wasm").read_bytes())
    results = {}
    for name, (_, _, rev, _) in builds.items():
        root = Path(name)
        backend = root / "node_modules/@wasys-dev/unkernel/dist/core/wasys-backend.js"
        if not backend.resolve().is_relative_to(root.resolve()):
            raise ValueError("expected a standalone benchmark install")
        content = backend.read_text()
        if content.count(original) != 1:
            raise ValueError("unexpected SDK compiler pin")
        compiler = Path(f"{name}.wasm")
        pin = sha(compiler.read_bytes())
        # Keep the SDK's normal integrity check and change only its expected digest.
        backend.write_text(content.replace(original, pin))
        results[name] = {"sha256": pin, "source": rev}
    if results["base"]["sha256"] == results["candidate"]["sha256"]:
        raise ValueError("expected two different compilers")
    Path("compiler-pair.json").write_text(json.dumps(results, indent=2) + "\n")


if __name__ == "__main__":
    {"download": download, "stage": stage}[sys.argv[1]]()
