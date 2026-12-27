# Paired Linux SDK benchmarks

Run the manual workflow on main while the two pinned SDK push artifacts
are available. It compares the SDK before and after cross-page branch
support. Both use the same v0.1.0 Linux kernel, Alpine image and compiler.
It cannot establish a speedup from newer compiler code.

Build the two freestanding SSE2 x86-64 ELF files once and compare every
workload, loop count and result digest with the same binaries run natively.
The clock surrounds a group of operations, not one invocation of libc.
Each line reports the median of seven samples in one process. The copy
offset labels 0, 1 and 3 denote source/destination offsets 0/0, 1/1 and 3/7.
Search varies alignment and hit position (including misses). See search.c
for the exact positions. Native outputs are correctness references.

Each VM gets a fresh Node process and cache directory. Prompt time starts
just before createKernel and ends at the first interactive prompt. Assets
are local, so this excludes network time. A successful round requires both
programs, Linux poweroff, compiler closure and balanced installation slots.
Each SDK runs first in three of the six pairs. The summary reports medians
of absolute times and paired candidate/base ratios with their full range.
Lower elapsed time is better. Shared runners are noisy. Treat this as
diagnostic evidence, not a timing threshold or a comparison with other VMs.

Each ELF repeats the six cases in reverse inside the same process. Every
repeat must have the same digest. Compare identical cases across the two
passes to distinguish early tiering effects from persistent throughput
changes. Both passes use the same clock and the same inner loop.

Use the optional observe input to time synchronous compiler and installation
imports through the first prompt. Counters distinguish initial compiles,
staged second pages and declined grants. Status 5 requests a page and is
not a five-byte output module. Retry time includes useful work and is not
an estimate of recoverable overhead. Instrumentation changes absolute timings;
compare only paired runs with the same setting. No guest addresses are logged.

The optional `compilers` comparison holds the SDK fixed at the cross-page
build. It stages two hash-pinned wafex main builds in separate throwaway
installs. Only the expected compiler hash changes in each installed SDK.
Neither the source packages nor the release assets change. Keep the output
`compiler-pair.json` with `results.jsonl` for verification by `report.py`.
This is a development benchmark. It does not qualify either binary for release.

With `fp` enabled the same Linux boot also runs a static x86-64 ELF with
333,333 dependent ADDPS/MULPS/SUBPS triplets per sample. The first pass
includes initial loop translation. The steady measurement is the median
of the next five passes. Each starts at MXCSR 0x1f80. All four result
lanes and the final MXCSR must match the native run for every sample.
The workload tests finite normal inputs. It does not cover exceptional lanes.
When both `fp` and `compilers` are selected the pins compare wafex
`00df922e` and `e91592b8` (guarded packed arithmetic). Leave `fp` off
to repeat the direct-call preflight comparison. The input archives are
short-lived CI artifacts. Missing or expired pins stop the run.
