# SPDX-License-Identifier: MIT
"""Collect the Alpine 3.21.3 sources without running third-party package recipes."""
import hashlib
import io
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
INVENTORY = HERE / "alpine-packages.json"
MIRROR = "https://distfiles.alpinelinux.org/distfiles/v3.21/"
FALLBACK = {
    "protocols-6.4": "https://salsa.debian.org/md/netbase/-/raw/v6.4/etc/protocols",
    "services-6.4": "https://salsa.debian.org/md/netbase/-/raw/v6.4/etc/services",
    "busybox-1.37.0.tar.bz2": "https://busybox.net/downloads/busybox-1.37.0.tar.bz2",
    "apk-tools-v2.14.6.tar.gz": "https://gitlab.alpinelinux.org/alpine/apk-tools/-/archive/v2.14.6/apk-tools-v2.14.6.tar.gz",
    "ca-certificates-20241121.tar.bz2": "https://gitlab.alpinelinux.org/alpine/ca-certificates/-/archive/20241121/ca-certificates-20241121.tar.bz2",
    "musl-1.2.5.tar.gz": "https://musl.libc.org/releases/musl-1.2.5.tar.gz",
    "openssl-3.3.3.tar.gz": "https://github.com/openssl/openssl/releases/download/openssl-3.3.3/openssl-3.3.3.tar.gz",
    "pax-utils-1.3.8.tar.xz": "https://dev.gentoo.org/~sam/distfiles/app-misc/pax-utils/pax-utils-1.3.8.tar.xz",
    "zlib-1.3.1.tar.gz": "https://zlib.net/fossils/zlib-1.3.1.tar.gz",
}


def check_sources(directory, version):
    text = (directory / "APKBUILD").read_text()
    pkgver, pkgrel = version.rsplit("-r", 1)
    if not {f"pkgver={pkgver}", f"pkgrel={pkgrel}"} <= set(text.splitlines()):
        raise ValueError(f"unexpected version in {directory.name}")
    entries = re.findall(r"^([a-f0-9]{128})  (\S+)$", text, re.M)
    for digest, name in entries:
        if Path(name).name != name or name in (".", ".."):
            raise ValueError("unexpected source filename")
        path = directory / name
        if not path.exists() and not path.is_symlink() and name in FALLBACK:
            for url in (MIRROR + name, FALLBACK[name]):
                attempt = subprocess.run(["curl", "-fsSL", "--proto", "=https", "--max-time",
                                          "120", "--retry", "2", "-o", str(path), url], check=False)
                if attempt.returncode == 0 and hashlib.sha512(path.read_bytes()).hexdigest() == digest:
                    break
                path.unlink(missing_ok=True)
        if not path.is_file() or hashlib.sha512(path.read_bytes()).hexdigest() != digest:
            raise ValueError(f"missing or invalid {directory.name}/{name}")
    print(f"{directory.name} {version} verified {len(entries)} inputs", flush=True)
    return len(entries)


def collect(temp, out):
    facts = json.loads(INVENTORY.read_text())
    packages = sorted(set((p["origin"], p["version"], p["commit"]) for p in facts))
    if len(facts) != 15 or len(packages) != 10:
        raise ValueError("unexpected Alpine package inventory")
    for name, version, commit in packages:
        if not re.fullmatch("[a-f0-9]{40}", commit) or not re.fullmatch("[a-z0-9-]+", name):
            raise ValueError("invalid aports pin")
    root = temp / "alpine-3.21.3-sources"
    root.mkdir()
    shutil.copy(INVENTORY, root)
    shutil.copy(HERE / "runtime.sha256", root)
    shutil.copy(__file__, root)
    repo = temp / "aports"
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    git = ["git", "-C", str(repo)]
    subprocess.run([*git, "fetch", "--quiet", "--depth=1", "--no-tags",
                    "https://github.com/alpinelinux/aports.git", *[p[2] for p in packages]], check=True)
    total = 0
    for name, version, commit in packages:
        target = root / name
        target.mkdir()
        tree = f"{commit}:main/{name}"
        archive = subprocess.check_output([*git, "archive", tree])
        # aports uses links within recipes (e.g. post-upgrade -> post-install).
        # The data filter rejects absolute links and links escaping the recipe.
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            tar.extractall(target, filter="data")
        total += check_sources(target, version)
    if total != 124:
        raise ValueError(f"unexpected number of source hashes: {total}")
    out.mkdir()
    output = out / "alpine-3.21.3-sources.tar.gz"
    subprocess.run(["tar", "--sort=name", "--mtime=@0", "--numeric-owner", "--owner=0",
                    "--group=0", "-C", str(temp), "-czf", str(output), root.name], check=True)
    (out / "ALPINE-SHA256SUMS").write_text(hashlib.sha256(output.read_bytes()).hexdigest() + "  " + output.name + "\n")


if __name__ == "__main__":
    with TemporaryDirectory() as tmp:
        collect(Path(tmp), Path(sys.argv[1]).resolve())
