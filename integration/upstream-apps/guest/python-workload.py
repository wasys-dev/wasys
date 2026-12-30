# SPDX-License-Identifier: MIT
import hashlib
import json
import platform
import sys
import zlib

phase = sys.argv[1]
assert phase in ("cold", "warm")
assert platform.machine() == "x86_64"
assert sum(range(10_000)) == 49_995_000
assert hashlib.sha256(b"").hexdigest() == (
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
)
value = {"arch": platform.machine(), "phase": phase, "sum": 49_995_000}
assert json.loads(json.dumps(value, sort_keys=True)) == value
payload = b"wasys upstream apps python workload"
assert zlib.decompress(zlib.compress(payload)) == payload
print(
    "C3_PY_OK "
    f"phase={phase} version={sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro} "
    "arch=x86_64 sum=49995000 sha256=verified json=roundtrip imports=ok zlib=roundtrip"
)
