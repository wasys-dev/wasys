#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Dynamic Python zlib.crc32 / zlib.adler32 correctness probe for upstream kwemu (Z3 Wave 4)."""

import hashlib
import json
import sys
import zlib

NONCANON_SEEDS = [
    0x00000000,
    0x00000001,
    0x0000FFF1,
    0x0000FFFF,
    0xFFF10000,
    0xFFFF0000,
    0xFFFFFFFF,
    0x1234FFFF,
    0xFFFF1234,
]

BOUNDARY_SIZES = [
    0,
    1,
    15,
    4095,
    4096,
    4097,
    5551,
    5552,
    5553,
    65536,
    262144,
    1048576,
    1048576 + 17,
]


def make_payload(size: int) -> bytes:
    if size == 0:
        return b""
    pattern = bytes((i * 131 + 17) & 0xFF for i in range(256))
    reps, rem = divmod(size, len(pattern))
    return pattern * reps + pattern[:rem]


def main() -> int:
    kat_crc_empty = zlib.crc32(b"") & 0xFFFFFFFF
    kat_adler_empty = zlib.adler32(b"") & 0xFFFFFFFF
    kat_crc_123 = zlib.crc32(b"123456789") & 0xFFFFFFFF
    kat_adler_123 = zlib.adler32(b"123456789") & 0xFFFFFFFF

    if kat_crc_empty != 0x00000000 or kat_adler_empty != 0x00000001:
        sys.stderr.write(f"KAT empty mismatch: crc={kat_crc_empty:#x} adler={kat_adler_empty:#x}\n")
        return 1
    if kat_crc_123 != 0xCBF43926 or kat_adler_123 != 0x091E01DE:
        sys.stderr.write(f"KAT 123456789 mismatch: crc={kat_crc_123:#x} adler={kat_adler_123:#x}\n")
        return 1

    results = {
        "zlib_version": zlib.ZLIB_VERSION,
        "kat": {
            "crc_empty": f"{kat_crc_empty:08x}",
            "adler_empty": f"{kat_adler_empty:08x}",
            "crc_123456789": f"{kat_crc_123:08x}",
            "adler_123456789": f"{kat_adler_123:08x}",
        },
        "noncanon_empty": {},
        "noncanon_short": {},
        "sizes": {},
        "split_mismatch": 0,
    }

    short_buf = b"wasys-thunk-check"
    for seed in NONCANON_SEEDS:
        key = f"{seed:08x}"
        results["noncanon_empty"][key] = {
            "crc32": f"{zlib.crc32(b'', seed) & 0xFFFFFFFF:08x}",
            "adler32": f"{zlib.adler32(b'', seed) & 0xFFFFFFFF:08x}",
        }
        results["noncanon_short"][key] = {
            "crc32": f"{zlib.crc32(short_buf, seed) & 0xFFFFFFFF:08x}",
            "adler32": f"{zlib.adler32(short_buf, seed) & 0xFFFFFFFF:08x}",
        }

    for size in BOUNDARY_SIZES:
        buf = make_payload(size)
        crc_full = zlib.crc32(buf) & 0xFFFFFFFF
        adler_full = zlib.adler32(buf) & 0xFFFFFFFF

        if size > 4096:
            split = 4097 if size > 5552 else 4096
            crc_split = zlib.crc32(buf[split:], zlib.crc32(buf[:split])) & 0xFFFFFFFF
            adler_split = zlib.adler32(buf[split:], zlib.adler32(buf[:split])) & 0xFFFFFFFF
            if crc_split != crc_full or adler_split != adler_full:
                results["split_mismatch"] += 1

        results["sizes"][str(size)] = {
            "crc32": f"{crc_full:08x}",
            "adler32": f"{adler_full:08x}",
        }

    if results["split_mismatch"] != 0:
        sys.stderr.write(f"split_mismatch={results['split_mismatch']}\n")
        return 1

    canonical = json.dumps(results, sort_keys=True, separators=(",", ":"))
    results["digest"] = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    print("PY_ZLIB_RESULT=" + json.dumps(results, sort_keys=True, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
