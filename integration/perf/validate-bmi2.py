# SPDX-License-Identifier: MIT
"""Run bmi2.elf only when Linux advertises BMI2 and verify its full output."""
import re
from pathlib import Path
import subprocess
import sys

ITERATIONS = 250_000
SAMPLES = ("warmup", "1", "2", "3", "4", "5", "6")
MASKS = {
    "32-contig": (32, 0x89ABCDEF, 7, [0x0000FFFF, 0x0003FFFC, 0x000FFFF0,
        0x003FFFC0, 0x00FFFF00, 0x03FFFC00, 0x0FFFF000, 0x3FFFC000]),
    "32-sparse": (32, 0x89ABCDEF, 7, [0x01010101, 0x02020202, 0x04040404,
        0x08080808, 0x10101010, 0x20202020, 0x40404040, 0x80808080]),
    "64-contig": (64, 0x0123456789ABCDEF, 13, [0x000000000000FFFF,
        0x00000000003FFFC0, 0x000000000FFFF000, 0x00000003FFFC0000,
        0x000000FFFF000000, 0x00003FFFC0000000, 0x000FFFF000000000,
        0x03FFFC0000000000]),
    "64-sparse": (64, 0x0123456789ABCDEF, 13, [0x0101010101010101,
        0x0202020202020202, 0x0404040404040404, 0x0808080808080808,
        0x1010101010101010, 0x2020202020202020, 0x4040404040404040,
        0x8080808080808080]),
}
LINE = re.compile(r"^BMI2 case=(\S+) sample=(\S+) ns=(0x[0-9a-f]+) "
                  r"pdep=(0x[0-9a-f]{16}) pext=(0x[0-9a-f]{16})$")


def has_linux_bmi2():
    try:
        for line in Path("/proc/cpuinfo").read_text().splitlines():
            if line.startswith("flags"):
                return "bmi2" in line.split()
    except OSError:
        return False
    return False


def deposit(value, mask, width):
    result = 0
    source_bit = 0
    for output_bit in range(width):
        bit = 1 << output_bit
        if mask & bit:
            if value & (1 << source_bit):
                result |= bit
            source_bit += 1
    return result


def extract(value, mask, width):
    result = 0
    output_bit = 0
    for source_bit in range(width):
        bit = 1 << source_bit
        if mask & bit:
            if value & bit:
                result |= 1 << output_bit
            output_bit += 1
    return result


def rol(value, width, count):
    limit = (1 << width) - 1
    count %= width
    return ((value << count) | (value >> (width - count))) & limit


def expected(case):
    width, source, rotation, masks = MASKS[case]
    limit = (1 << width) - 1
    pdep_period = 0
    pext_period = 0
    for index in range(width):
        mask = masks[index & 7]
        deposited = deposit(source, mask, width)
        pdep_period = (pdep_period + deposited) & limit
        pext_period = (pext_period + extract(deposited, mask, width)) & limit
        source = rol(source, width, rotation)
    pdep_sum = (pdep_period * (ITERATIONS // width)) & limit
    pext_sum = (pext_period * (ITERATIONS // width)) & limit
    source = MASKS[case][1]
    for index in range(ITERATIONS % width):
        mask = masks[index & 7]
        deposited = deposit(source, mask, width)
        pdep_sum = (pdep_sum + deposited) & limit
        pext_sum = (pext_sum + extract(deposited, mask, width)) & limit
        source = rol(source, width, rotation)
    return pdep_sum, pext_sum


def main():
    args = sys.argv[1:]
    emit_output = args[-1] == "--emit-output" if args else False
    if emit_output:
        args = args[:-1]
    if len(args) > 1:
        raise SystemExit("usage: validate.py [bmi2-elf] [--emit-output]")
    elf = Path(args[0]) if args else Path(__file__).with_name("bmi2.elf")
    if not has_linux_bmi2():
        print("BMI2_SKIP: Linux CPU flags omit bmi2; ELF not executed")
        return 77
    result = subprocess.run([str(elf.resolve())], check=False, capture_output=True, text=True)
    if result.returncode == 77 and "BMI2_UNSUPPORTED" in result.stdout:
        print("BMI2_SKIP: CPUID.7.0 does not advertise BMI2")
        return 77
    if result.returncode != 0:
        raise SystemExit(f"BMI2 ELF failed with {result.returncode}: {result.stderr}")
    lines = result.stdout.splitlines()
    if not lines or lines[-1] != "BMI2_OK":
        raise SystemExit("missing BMI2_OK")
    measurements = []
    for line in lines[:-1]:
        match = LINE.fullmatch(line)
        if not match:
            raise SystemExit(f"malformed output: {line!r}")
        case, sample, elapsed, pdep, pext = match.groups()
        measurements.append((case, sample, int(elapsed, 16), int(pdep, 16), int(pext, 16)))
    expected_order = [(case, sample) for case in MASKS for sample in SAMPLES]
    if [(case, sample) for case, sample, *_ in measurements] != expected_order:
        raise SystemExit("missing or reordered case/sample output")
    for case in MASKS:
        pdep_sum, pext_sum = expected(case)
        for got_case, sample, elapsed, pdep, pext in measurements:
            if got_case == case and (elapsed <= 0 or (pdep, pext) != (pdep_sum, pext_sum)):
                raise SystemExit(f"result mismatch in {case}/{sample}")
    if emit_output:
        sys.stdout.write(result.stdout)
    else:
        print(f"BMI2_VALIDATION_OK cases=4 samples={len(measurements)} bmi2_ops="
              f"{len(measurements) * ITERATIONS * 2}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
