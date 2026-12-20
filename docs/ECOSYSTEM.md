# Source and license map

The SDK runs a Linux port built for WebAssembly. A Wasm process can use the port directly. For an x86_64 or arm64 ELF program, the base image also provides a translator. The compatibility layer exposes common operations from unkernel, which has its own kernel and user-mode emulator.

| Repository | Role |
| --- | --- |
| [wasys](https://github.com/wasys-dev/wasys) | Host SDK, CLI, compatibility entry points, image builder and packaging scripts |
| [unkernel](https://github.com/wasys-dev/unkernel) | Compatibility reference and optional kwemu backend with Linux process support |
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

The SDK and its MIT-licensed unkernel-derived portions retain their respective notices. The kernel and BusyBox carry GPL terms. Other linked libraries have their own terms. Consult the individual package manifests, source trees and notices before redistribution.

The two candidate initramfs images use Ubuntu static BusyBox 1:1.36.1-6ubuntu3.1 binaries and the associated glibc 2.39-0ubuntu8.2 source package. The BusyBox development repository above is separate from these inputs. The kit contains a source archive for the Linux revision and the kernel configuration. Its inventory of third-party licenses is broader than the confirmed link inputs. Matching all SDK runtime components to build records remains an open release check.
