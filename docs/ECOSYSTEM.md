# Source and license map

> Historical workspace documentation. For the published 0.1.0 package, see the [current quick start](QUICKSTART.md).

Wasys combines a kernel, user space and a host runtime. The v0.1.0 candidate pairs Linux on WebAssembly with wafex for x86_64 and arm64 programs. The [architecture guide](ARCHITECTURE.md) traces both execution paths and explains how the unkernel compatibility API relates to backend selection.

| Repository | Role |
| --- | --- |
| [wasys](https://github.com/wasys-dev/wasys) | SDK monorepo. The root currently ships `wasys` alongside `packages/core`. The [workspace plan](SDK-DESIGN.md#proposed-source-layout) covers the facade, Linux adapter, images, storage, devices and CLI. |
| [unkernel](https://github.com/wasys-dev/unkernel) | Maintained fork of [pithings/unkernel](https://github.com/pithings/unkernel). Supplies shared MIT SDK modules, a compatibility entry point and the optional Linux/kwemu backend. |
| [wafex](https://github.com/wasys-dev/wafex) | Wasm translation backend, runtime and FEX revision pin |
| [FEX](https://github.com/wasys-dev/FEX) | Frontends, intermediate representation and Linux syscall handling used by wafex |
| [linux-wasm-builder](https://github.com/wasys-dev/linux-wasm-builder) | Integrates kernel, distro and toolchain revisions and records kernel build inputs |
| [distro](https://github.com/wasys-dev/distro) | Runtime packages, Nix package definitions and browser checks |
| [linux](https://github.com/wasys-dev/linux) | Linux source with the WebAssembly architecture port |
| [llvm-project](https://github.com/wasys-dev/llvm-project) | LLVM, Clang and linker changes for the target |
| [musl](https://github.com/wasys-dev/musl) | Linux-on-Wasm C library port |
| [go](https://github.com/wasys-dev/go) | Go toolchain work for the target |
| [libc](https://github.com/wasys-dev/libc) | Rust platform bindings |
| [busybox](https://github.com/wasys-dev/busybox) | BusyBox port and development tree |
| [jemalloc](https://github.com/wasys-dev/jemalloc) | Allocator fork referenced by the FEX tree |

The [three SDK packages](ARCHITECTURE.md#how-wasys-shares-code-with-unkernel) share code through package exports. Keep the MIT notices for reused or adapted SDK modules. The kernel and BusyBox carry GPL terms. Other linked libraries have their own terms. Consult the individual package manifests, source trees and notices before redistribution.

The two candidate initramfs images use Ubuntu static BusyBox 1:1.36.1-6ubuntu3.1 binaries and the associated glibc 2.39-0ubuntu8.2 source package. The BusyBox development repository above is separate from these inputs. The kit contains a source archive for the Linux revision and the kernel configuration. Its inventory of third-party licenses is broader than the confirmed link inputs. Matching all SDK runtime components to build records remains an open release check.
