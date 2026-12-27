# Wasys 0.1.0 x86-64 runtime inputs

The kernel and compiler ship separately from the npm packages. Match binaries
against `runtime.sha256`. Each project retains its own licenses and notices.
The Alpine disk image has a separate source inventory and is outside this archive.

* `linux` is Linux 7.3.8 with all 57 patches from the pinned x86-exp series
  applied once. Its final Git tree is recorded in REVISIONS. Use the existing
  tree as LINUX_SRC. Do not apply the patch series a second time.
* `unkernel/kernel` includes build scripts, toolchain patches and configuration.
  `kwfex/backends/wafex/build-track-b-kernel.sh` links the single-vCPU
  hybrid runtime. The init program is in `kwfex/test/wafex/alpine-rc-init.c`.
* `wafex` supplies the compiler and runtime source for the candidate.
  `build-tools/scripts/snapshot-ci` supplies the subsequent CI staging scripts
  and ordered FEX patches. Use those tools with the candidate sources rather
  than substituting the newer build-tools runtime. The cache settings are
  65536 entries, 8192 L1 entries, a 64-block chain cap, 1024 tail entries
  and 65536 function slots.
* `wafex/External/FEX` includes SoftFloat and Cephes. Selected build
  dependencies are populated at their recorded gitlinks. Other optional
  dependencies are listed in the corresponding .gitmodules files.

The archive records source identity. Creating it alone does not establish
a reproducible binary rebuild or verify the public download URLs.
