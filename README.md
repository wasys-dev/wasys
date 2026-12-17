# wasys

MIT-licensed TypeScript/JavaScript SDK for Linux-on-WebAssembly (`vmlinux.wasm`), with an Unkernel-compatible top-level API plus optional `@wasys-dev/code-arena` and `@wasys-dev/web-devices` integrations.

## Features

- **Unkernel-compatible API**: `createKernel`, `fetchDistro`, `nodeFs`, `MemFs`, `openDisk`, `openDataDisk`, `openHttpDisk`, `directBackend`, `wispBackend`, `policyBackend`, `vm.exec`, `vm.spawn`, `vm.mount`, `vm.onOutput`, `vm.write`, `vm.stop`, `vm.stats`.
- **Zero-config Distro & Rosetta-style Binary Routing**:
  - `createKernel({ distro: await fetchDistro("alpine") })` requires no architecture flag (`fetchDistro` defaults to `x86_64` and accepts an optional `{ arch }` override such as `"arm64"`, `"riscv64"`, `"arm32"`, `"riscv32"`, or `"wasm"`).
  - Native `.wasm` binaries execute directly on `vmlinux.wasm`; cross-architecture Linux ELFs (`x86_64`, `x86_32`, `arm64`, `arm32`, `riscv64`, `riscv32`) are identified via `binfmt_misc` / ELF `e_machine` (`detectBinaryArch`) and translated transparently through `wafex` (`FEXCore::IR` → Wasm64 JIT).
- **100% MIT**: Contains only TypeScript SDK code and runtime interface definitions; no GPL kernel sources are bundled.

## Quick Start (Node.js)

```ts
import { createKernel, fetchDistro } from "wasys";

const vm = await createKernel({ distro: await fetchDistro("alpine") });
vm.onOutput((bytes) => process.stdout.write(bytes));
vm.write("uname -a; poweroff\n");

const { code, kind } = await vm.exited;
```

With an optional distro architecture override:

```ts
const vm = await createKernel({
  distro: await fetchDistro("alpine", { arch: "arm64" }),
});
```
