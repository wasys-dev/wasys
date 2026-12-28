# Wasys system architecture

> Historical workspace documentation. For the published 0.1.0 package, see the [current quick start](QUICKSTART.md).

Wasys is an operating system platform built around WebAssembly. WebAssembly
provides the execution environment for the kernel and native user programs.
The kernel supplies operating system services. A host application can start
the system from Node.js or a browser using the `wasys` SDK.

Linux is the first kernel port. The v0.1.0 candidate includes two Linux
user-space images, one for x86_64 and one for arm64 (AArch64). Both boot
the same Wasm kernel. Supporting other kernels is a longer-term design goal.

## System, kernel, execution and host

The [SDK design](SDK-DESIGN.md) separates four decisions. Each system
supports specific combinations of the other three.

| Layer | Question | Example |
| --- | --- | --- |
| System | Which components boot and operate together? | The default Wasys Linux installation or the optional unkernel system |
| Kernel | Which implementation provides OS services? | The Wasys port of Linux compiled to `vmlinux.wasm` |
| Execution | How does a program run? | Direct Linux/Wasm execution or ELF translation through wafex |
| Host | Where do the runtime and devices run? | Node.js or a browser |

For example, changing the bundled image from arm64 to x86_64 changes the
user programs and the instructions wafex translates. The kernel and host
can stay the same. By contrast, selecting the unkernel system changes both
the kernel build and the translator.

## SDK repository boundary

The [SDK monorepo plan](SDK-DESIGN.md#proposed-source-layout) puts the
unscoped `wasys` package, core, Linux adapter, images, storage, devices
and CLI in one npm workspace tree. Today the root still ships the SDK.
The move to a private workspace root preserves application imports.
Linux is one system adapter. Another kernel can supply its own adapter
without implementing Linux process or filesystem APIs.

The [source repositories](ECOSYSTEM.md) for the kernel, runtime,
translator and toolchains keep independent release histories. The
unkernel fork also stays separate so maintainers can [merge upstream
changes](SDK-MIGRATION.md#following-upstream) and verify a pinned SDK
before updating Wasys.

## How Wasys shares code with unkernel

Wasys maintains a [small set of changes](https://github.com/wasys-dev/unkernel)
on top of [pithings/unkernel](https://github.com/pithings/unkernel). The
fork serves two roles. It supplies reusable MIT-licensed SDK modules to
Wasys and provides a way to boot the upstream Linux and kwemu system.
Only the second role requires the unkernel image.

The three SDK packages have the following required npm dependencies
among themselves. Each arrow points from a package to its dependency.

```text
wasys ──► @wasys-dev/unkernel ──► @wasys-dev/core
  └────────────────────────────► @wasys-dev/core
```

- `wasys` owns the system API, host integration and Linux/wafex startup.
  It reuses the fork's SDK exports for tasks such as disk access,
  networking and browser devices.
- `@wasys-dev/unkernel` keeps the upstream SDK and adds a small set of
  exports and backend selection hooks. It declares `wasys` as an optional
  peer and can load it on demand to find its registered adapter.
- `@wasys-dev/core` supplies the shared registry and asset resolver.
  It has no dependency on either SDK.

For example, a browser application can use the fork's audio helpers
while running an x86_64 program through wafex. Reusing the helpers
does not boot kwemu. Keep the SDK packages separate from GPL kernel
and renderer assets. The resolver supports packaged assets, configured
mirrors and offline operation. See the [source and license map](ECOSYSTEM.md)
and the [upstream update procedure](SDK-MIGRATION.md#following-upstream).

## What runs where

```text
Node.js or browser application
  └─ wasys SDK                         boot, exec, streams, shutdown
      └─ default backend               Wasm runtime, workers, host resources
          └─ Linux (vmlinux.wasm)      processes, files, pipes, signals
              ├─ Linux/Wasm program    native Wasm execution
              └─ wafex (/FEX)          Wasm user-space translator
                  └─ x86_64 or arm64 Linux ELF program
```

The diagram shows which layer provides each service. It does not prescribe
a worker per process. Workers execute runtime tasks, while Linux manages
process IDs, file descriptors and child lifetimes. For example, a shell
pipeline needs two commands to share a pipe, close unused descriptors and
report their exit status. The [candidate results](V0.1.0-CANDIDATE.md)
record the process, signal, pipe and child-reaping checks for each image.

## Following a command through the system

Consider the [`uname -m` example](../README.md#run-a-command) with
`arch: "arm64"`. You can also run it from the [CLI](OFFLINE-KIT.md#nodejs).

1. The host calls `createKernel`. The default backend loads the Linux kernel
   and the arm64 initial filesystem. The filesystem includes the Wasm
   command agent, wafex and the arm64 BusyBox tools.
2. The host calls `vm.exec("/bin/uname", ["-m"])`. The command agent requests
   execution inside Linux. In this image, the command runs arm64 ELF code.
   The [image builder](../scripts/build-base-initramfs.mjs) sets up the
   Linux binary format rules for running supported ELF files through `/FEX`.
3. wafex uses FEX to decode instructions and generate intermediate
   representation. Its JIT emits Wasm. The Linux emulation layer handles
   the program's syscall ABI, including pointer and structure conversions
   where required, and uses the Wasm Linux port for kernel services.
4. The host receives standard output and the command's exit status.
   The system can run another command. Stopping the runtime and observing
   a Linux shutdown are separate checks.

A program built for the Linux/Wasm ABI takes a shorter path. Linux loads
its Wasm executable directly. The command agent itself is one example.
This path avoids CPU instruction translation. An arbitrary browser or WASI
module may expect a different set of imports and startup conventions.

## Who manages addresses?

The default Linux kernel uses `CONFIG_MMU=n`. Native Linux/Wasm programs
access bounded linear memory with ordinary Wasm loads and stores. A Linux
allocation request cannot make an arbitrary virtual address accessible to
those instructions.

For translated ELF code, wafex manages a software address space (SoftMMU).
It tracks mappings and permissions and translates program addresses for
memory accesses and syscall buffers. This keeps the translation work on
the ELF path. For example, the pointer passed to `write` by an arm64 program
must resolve to the bytes that program can read.

wafex tracks copy-on-write (COW) state for private file mappings. A write to
a private page must stay private to that mapping. This is a narrower
guarantee than general page sharing across `fork()`. The candidate does
not promise full MMU-backed fork behavior or unrestricted multithreaded
fork. The SDK's `CowDisk` works at the storage layer and tracks changes to
a disk image independently of process memory.

## Choosing an API and a backend

The v0.1.0 SDK exposes `createKernel()`. The proposed Wasys entry point,
[`createSystem()`](SDK-DESIGN.md#proposed-wasys-api), would select a complete
system. Existing callers would keep their imports and backend options.

| Choice | What it controls |
| --- | --- |
| `wasys/node` or `wasys/web` | Host integration for Node.js or the browser |
| `wasys/unkernel` | Wasys compatibility entry point, currently re-exporting its host SDK |
| `@wasys-dev/unkernel` | The fork's SDK entry point with its own backend selection logic |
| `backend: "wasys"` | The default Linux port with wafex for foreign ELF binaries |
| `backend: "unkernel"` | The optional unkernel adapter, its own Linux image and kwemu |
| `arch: "x86_64"` or `arch: "arm64"` | The bundled user-space image for the default backend |

With both SDKs installed and no overrides, both compatibility entry
points use the Wasys Linux port. The [SDK design](SDK-DESIGN.md#available-today)
describes exceptions for explicit modules and automatic selection.
Both backends support Linux processes. Their device support, image
requirements and program compatibility can differ. When reporting
results, include the backend, image, host and workload.

## Adding another kernel

The [backend registry](../packages/core/src/registry.ts) lets an adapter
advertise capabilities and create a running system for a host platform.
The [SDK startup code](../src/core/backend.ts) selects an adapter by name.
Both current backends use Linux.

A future kernel port would need a boot image, runtime integration and a
user-space ABI of its own. Its adapter would need to map the host's
requests for program execution, I/O and shutdown to that kernel and
document unsupported operations. Registering an adapter alone cannot
provide Linux syscall compatibility. A new port would need its own
installation, execution and shutdown evidence on each supported host.

See the [source and license map](ECOSYSTEM.md) for the projects that build
these components and the terms that apply to each.
