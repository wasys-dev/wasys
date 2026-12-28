#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Create an ext4 lab disk from a trusted, shell-equipped amd64 image."""
import json
import os
from pathlib import Path
import shlex
import subprocess as sp
import sys
import tempfile


def launch_script(config, args):
    if config.get("User") not in ("", None, "root", "0", "0:0", "root:root"):
        raise ValueError("This preview runs as root. Non-root images are unsupported.")
    if config.get("Volumes"):
        raise ValueError("Image-declared volumes are not supported.")
    argv = (config.get("Entrypoint") or []) + (args or config.get("Cmd") or [])
    if not argv or not argv[0] or argv[0].startswith("-"):
        raise ValueError("Provide an application command after the image name.")
    cwd = config.get("WorkingDir") or "/"
    if not cwd.startswith("/"):
        raise ValueError("WorkingDir must be absolute")
    env = config.get("Env") or []
    if any("=" not in v or v.startswith(("-", "=")) for v in env):
        raise ValueError("Invalid image environment")
    return "\n".join([
        "#!/bin/sh",
        "set -eu",
        "mount -t devtmpfs devtmpfs /dev",
        "mkdir -p /dev/shm",
        "mount -t tmpfs tmpfs /dev/shm",
        "cd " + shlex.quote(cwd),
        "exec " + shlex.join(["env", "-i", *env, *argv]),
        "",
    ])


def docker(*args):
    return sp.check_output(["docker", *args], text=True).strip()


def main(image, *args):
    if not image or image.startswith("-"):
        raise ValueError("Expected an image name")
    sp.run(["docker", "pull", "--platform=linux/amd64", image], check=True)
    meta = json.loads(docker("image", "inspect", image))[0]
    if (meta["Os"], meta["Architecture"]) != ("linux", "amd64"):
        raise ValueError("Expected linux/amd64")
    print("Exporting", meta["Id"], flush=True)
    script = launch_script(meta["Config"], list(args))
    out = Path("dist/lab").resolve()
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out) as temp:
        folder = Path(temp)
        launcher = folder / "launcher"
        launcher.write_text(script)
        # Docker flattens the layers and whiteouts. The selected image never starts.
        container = docker("create", "--platform=linux/amd64", "--entrypoint", "/bin/sh", meta["Id"])
        try:
            with sp.Popen(["docker", "export", container], stdout=sp.PIPE) as export:
                sp.run([
                    "docker", "run", "--rm", "-i", "--platform=linux/amd64",
                    "-v", f"{folder}:/out", "alpine:3.21", "sh", "-eu", "-c", """
                    apk add --no-cache e2fsprogs </dev/null
                    mkdir /image
                    tar -C /image -xf -
                    test -e /image/bin/sh || test -L /image/bin/sh
                    test ! -e /image/wasys-start && test ! -L /image/wasys-start || exit 1
                    cp /out/launcher /image/wasys-start
                    for dir in dev proc tmp; do test -d /image/$dir || mkdir /image/$dir; done
                    size=$(du -sm /image | cut -f1)
                    truncate -s "$((size+size/4+32))M" /out/apps.ext4
                    mkfs.ext4 -q -F -O ^has_journal -d /image /out/apps.ext4
                    """
                ], stdin=export.stdout, check=True)
                if export.wait():
                    raise RuntimeError("Docker export failed")
        finally:
            sp.run(["docker", "rm", "-v", container], check=True)
        os.replace(folder / "apps.ext4", out / "apps.ext4")
    print("Open", out / "apps.ext4", "in the app lab")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit("Usage: python3 oci/export.py IMAGE [CMD ...]")
    main(*sys.argv[1:])
