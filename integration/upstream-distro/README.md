# Upstream `kwemu` x86-64 Alpine Distro Staging & Loader Proof

Independent staging and verification contract for the official upstream `kwemu` route (`pithings/unkernel @ 3aa13b15fb25da369d3ce861cd1b6f6ae491624d`, stock `kw_emu.h` ABI 9, `CONFIG_WASM_X86=y`, profiles `KWEMU` / `KWEMU_SMP`, shared rootfs).

The existing 0.1.x distro API (`src/core/distro.ts`), release manifests, and `integration/revisions.json` remain untouched and immutable.

## Files

- `manifest.json` — kernel pin, Alpine `3.21.3` **x86_64** (`linux/amd64`) inventory reference (`../alpine-packages.json`, read-only), required `libz.so.1` checksum exports, and strict ELF/loader policy.
- `elf-and-cpio.mjs` — zero-dependency Node parser/writer for `070701`/`070702` `newc` cpio (optional `.gz`), full ELF64 header/`PT_INTERP`/`PT_DYNAMIC`/`DT_NEEDED`/`DT_RUNPATH` (`$ORIGIN`) verifier, `SHT_DYNSYM` + `DT_HASH`/`DT_GNU_HASH` export checker, symlink resolution, and forbidden-entry checks.
- `oci-and-tar.mjs` — zero-dependency OCI layout directory / OCI `.tar`/`.tar.gz` archive and POSIX ustar/PAX tar layer reader with `.wh.<name>` / `.wh..wh..opq` whiteouts, hard-link resolution, SHA-256 blob digest verification, and strict `linux/amd64` enforcement (no silent `arm64` fallback).
- `verify-x86_64-loader.mjs` — CLI verifier outputting a JSON loader/ISA proof report (including `ociProvenance` and `libz` SHA-256/`SONAME`/exports) and exiting non-zero on any failure.
- `stage-x86_64-alpine.mjs` — deterministic `newc` cpio stager accepting rootfs dirs, `.cpio`/`.cpio.gz`, `.tar`/`.tar.gz`, OCI layout dirs, or OCI `.tar`/`.tar.gz` archives + overlays (for `C3` `integration/upstream-apps/`) and writing provenance JSON (`schemaVersion: 2`).
- `upstream-distro.test.mjs` — synthetic `node:test` suite for GitHub Actions CI.

## Hard Policies

- **No silent `arm64` substitution**:
  - Every ELF64 in the staged image must be little-endian `EM_X86_64 (62)`. Any `EM_AARCH64 (183)` binary or `ld-musl-aarch64` / `libc.musl-aarch64` entry fails verification.
  - Every OCI index/config must match `os === "linux"` and `architecture === "amd64"` with verified `sha256:` blob digests.
- **No `wafex`/`FEX` injection**: entries matching `wafex`, `FEX`, `FEXServer`, `libFEX*`, or `libwafex*` are rejected.
- **Strict dynamic loader closure & `libz.so.1` export proof**:
  - Every dynamic ELF must use `PT_INTERP = /lib/ld-musl-x86_64.so.1`, and every `DT_NEEDED` soname must resolve inside `$ORIGIN`/rpath/runpath or `/lib:/usr/lib` to an `EM_X86_64` ELF64 object.
  - With `--require-libz`, `libz.so.1` must also export `crc32`, `adler32`, `crc32_z`, and `adler32_z` (defined `STB_GLOBAL`/`STB_WEAK`, never `SHN_UNDEF`); its `SHA-256` and `SONAME` are recorded in provenance for `H3` (`thunk/guest/`) and `Z2` (`thunk/service/`).

## Interface for `C3` (`integration/upstream-apps/`)

Stage a shared x86-64 Alpine rootfs from an OCI layout directory, OCI `.tar.gz` archive, plain `.tar.gz`, `.cpio`, or rootfs directory with optional overlays:

```sh
node integration/upstream-distro/stage-x86_64-alpine.mjs \
  --base <alpine-3.21.3-amd64-oci-or-tar-or-dir> \
  --overlay <python-node-npm-overlay-dir-or-tar-or-cpio> \
  --require /usr/bin/python3 \
  --require /usr/bin/node \
  --require /usr/bin/npm \
  --require-libz \
  --out <shared-x86_64.cpio> \
  --provenance <shared-x86_64.provenance.json>
```

Pass `--require-oci` to enforce that `--base` is a valid OCI layout/archive.

Verify an existing image, OCI layout, or rootfs directory independently:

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
