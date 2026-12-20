#!/usr/bin/env python3
"""Build code-arena against the current distro working tree in an isolated directory."""
import argparse
import importlib.util
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import sys
from types import SimpleNamespace

p = argparse.ArgumentParser(description=__doc__)
p.add_argument("--wasm", required=True, type=Path)
p.add_argument("--out", required=True, type=Path)
a = p.parse_args()
root = Path(__file__).resolve().parents[1]
distro = root.parent / "linux-wasm-builder/sources/distro"
fex = root.parent / "fex-wasm-jit"
tsc = root / "node_modules/.bin/tsc"
revision = subprocess.check_output(["git", "-C", str(distro), "rev-parse", "HEAD"], text=True).strip()
spec = importlib.util.spec_from_file_location("arena_build", fex / "scripts/build-code-arena-runtime.py")
mod = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(mod)

def current_kernel(_distro, _revision, stage):
    target = stage / "packages/kernel"
    target.mkdir(parents=True)
    for name in ("src", "tsconfig.json", "package.json"):
        src = distro / "packages/kernel" / name
        if src.is_dir():
            shutil.copytree(src, target / name)
        else:
            shutil.copy2(src, target / name)
    return target

def current_arena(_distro, _revision, stage):
    target = stage / "packages/code-arena"
    target.mkdir(parents=True)
    for name in ("src", "package.json", "THIRD_PARTY_NOTICES.md"):
        src = distro / "packages/code-arena" / name
        if src.is_dir():
            shutil.copytree(src, target / name)
        elif src.is_file():
            shutil.copy2(src, target / name)
    return target

mod.export_kernel = current_kernel
mod.export_code_arena = current_arena
with tempfile.TemporaryDirectory(prefix="wasys-arena-base-") as temp:
    base = Path(temp)
    (base / "node_modules/@wasys-dev").mkdir(parents=True)
    (base / "node_modules/@wasys-dev/bytes").symlink_to(distro / "packages/bytes")
    (base / "vmlinux.wasm").symlink_to(a.wasm.resolve(strict=True))
    mod.build(SimpleNamespace(
        check_sync=None, patch_runtime_dir=None, sync_runtime_dir=None,
        distro_source=distro, revision=revision, base_kernel=base,
        tsc=str(tsc), out=a.out, helper=[], enable_display=False,
        enable_audio=False, enable_gpu=False,
    ))
manifest = a.out / "code-arena-build.json"
data = json.loads(manifest.read_text())
# The arena host may import additional modules beyond the builder's fixed list.
# Preserve generated replacements and include the rest of the current package.
arena_src = distro / "packages/code-arena/src"
arena_out = a.out / "kernel/dist/code-arena"
for src in arena_src.iterdir():
    if src.is_file() and src.suffix in (".js", ".ts") and not (arena_out / src.name).exists():
        shutil.copy2(src, arena_out / src.name)
digest = hashlib.sha256()
for directory in (distro / "packages/kernel/src", arena_src):
    for src in sorted(directory.rglob("*")):
        if src.is_file():
            digest.update(str(src.relative_to(distro)).encode() + b"\0")
            digest.update(src.read_bytes())
data["workingTreeSourceSha256"] = digest.hexdigest()
dist = a.out / "kernel/dist"
digest = hashlib.sha256()
for src in sorted(dist.rglob("*")):
    if src.is_file():
        digest.update(str(src.relative_to(dist)).encode() + b"\0")
        digest.update(src.read_bytes())
data["runtimeDistSha256"] = digest.hexdigest()
data["workingTreeSources"] = True
data["workingTreeStatus"] = subprocess.check_output(
    ["git", "-C", str(distro), "status", "--porcelain", "--untracked-files=no",
     "--", "packages/kernel", "packages/code-arena"], text=True).splitlines()
manifest.write_text(json.dumps(data, indent=2) + "\n")
