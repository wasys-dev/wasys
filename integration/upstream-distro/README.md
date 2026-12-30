# Upstream `kwemu` x86-64 Alpine Distro Staging & Loader Proof

Independent staging and verification contract for the official upstream `kwemu` route (`pithings/unkernel @ 3aa13b15fb25da369d3ce861cd1b6f6ae491624d`, stock `kw_emu.h` ABI 9, `CONFIG_WASM_X86=y`, profiles `KWEMU` / `KWEMU_SMP`, shared rootfs).

The existing 0.1.x distro API (`src/core/distro.ts`), release manifests, and `integration/revisions.json` remain untouched and immutable.

## Files

- `manifest.json` — kernel pin, Alpine `3.21.3` **x86_64** inventory reference (`../alpine-packages.json`, read-only), and strict ELF/loader policy.
- `elf-and-cpio.mjs` — zero-dependency Node parser/writer for `070701`/`070702` `newc` cpio (optional `.gz`), full ELF64 header/`PT_INTERP`/`PT_DYNAMIC`/`DT_NEEDED`/`DT_RUNPATH` verification, symlink resolution, and forbidden-entry checks.
- `verify-x86_64-loader.mjs` — CLI verifier outputting a JSON loader/ISA proof report and exiting non-zero on any failure.
- `stage-x86_64-alpine.mjs` — deterministic `newc` cpio stager with overlay support (for `C3` `integration/upstream-apps/`) and provenance JSON output.
- `upstream-distro.test.mjs` — synthetic `node:test` suite for GitHub Actions CI.

## Hard Policies

- **No silent `arm64` substitution**: every ELF64 in the staged image must be little-endian `EM_X86_64 (62)`. Any `EM_AARCH64 (183)` binary or `ld-musl-aarch64` / `libc.musl-aarch64` entry fails verification.
- **No `wafex`/`FEX` injection**: entries matching `wafex`, `FEX`, `FEXServer`, `libFEX*`, or `libwafex*` are rejected.
- **Strict dynamic loader closure**: every dynamic ELF must use `PT_INTERP = /lib/ld-musl-x86_64.so.1`, and every `DT_NEEDED` soname must resolve inside `$ORIGIN`/rpath/runpath or `/lib:/usr/lib` to an `EM_X86_64` ELF64 object.

## Interface for `C3` (`integration/upstream-apps/`)

Stage a shared x86-64 Alpine rootfs with one or more app overlays (directories or `.cpio`/`.cpio.gz` archives):

```sh
node integration/upstream-distro/stage-x86_64-alpine.mjs \
  --base <alpine-3.21.3-x86_64-rootfs-dir-or-cpio> \
  --overlay <python-node-npm-overlay-dir-or-cpio> \
  --require /usr/bin/python3 \
  --require /usr/bin/node \
  --require /usr/bin/npm \
  --require-libz \
  --out <shared-x86_64.cpio> \
  --provenance <shared-x86_64.provenance.json>
```

Verify an existing image or rootfs directory independently:

```sh
node integration/upstream-distro/verify-x86_64-loader.mjs \
  <shared-x86_64.cpio> \
  --require /usr/bin/python3 \
  --require /usr/bin/node \
  --require /usr/bin/npm \
  --require-libz \
  --out <loader-proof.json>
```

Both `KWEMU` (UP) and `KWEMU_SMP` (atomics) consume the exact same staged image and provenance SHA-256.

## CI Execution (No Local Builds/Tests)

```sh
node --test integration/upstream-distro/upstream-distro.test.mjs
```

Note: this directory defines the staging contract and verifier only; live boot proof against the official `pithings/unkernel @ 3aa13b15fb25da369d3ce861cd1b6f6ae491624d` binary waits for Desktop's upstream CI artifact.
