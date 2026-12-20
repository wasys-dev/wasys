# wasys

MIT-licensed TypeScript/JavaScript SDK for Linux-on-WebAssembly (`vmlinux.wasm`), with an Unkernel-compatible top-level API plus optional `@wasys-dev/code-arena`, `@wasys-dev/web-devices`, multi-arch ELF (`wafex`), and OCI container helpers.

## Features

- **Unkernel-compatible API**: `createKernel`, `fetchDistro`, `nodeFs`, `MemFs`, `openDisk`, `openDataDisk`, `openHttpDisk`, `CowDisk`, `directBackend`, `wispBackend`, `policyBackend`, `vm.exec`, `vm.spawn`, `vm.mount`, `vm.umount`, `vm.onOutput`, `vm.write`, `vm.resize`, `vm.stop`, `vm.stats`.
- **Live `@wasys-dev/kernel` Runtime Adapter**: Pass `runtime` (e.g. `import * as runtime from "@wasys-dev/kernel"`) and `initcpio` to `createKernel()` to boot a real `vmlinux.wasm` machine with `bootMachine`, `consoleDevice`, `entropyDevice`, `fileSystemDevice`, `framebufferPlugin`, `inputDevice`, `gpuDevice`, `soundDevice`, `vsockDevice`, and `ethernetDevice`.
- **Zero-config Distro & Rosetta-style Binary Routing**:
  - `createKernel({ distro: await fetchDistro("alpine") })` requires no architecture flag (`fetchDistro` defaults to `x86_64` and accepts an optional `{ arch }` override such as `"arm64"`, `"riscv64"`, `"arm32"`, `"riscv32"`, or `"wasm"`).
  - `detectBinaryArch`, `planBinaryExecution`, and `runBinaryOnKernel` route native `.wasm` binaries directly onto `vmlinux.wasm`, and route cross-architecture Linux ELFs (`x86_64`, `x86_32`, `arm64`, `arm32`, `riscv64`, `riscv32`) transparently through `wafex` (`FEXCore::IR` → Wasm64 JIT) or kernel `binfmt_misc`.
- **OCI / `unoci` Ecosystem Helpers**: `parseOciManifest`, `parseOciImageConfig`, `selectOciPlatformDescriptor`, `extractTarLayerToFs` (including `.wh.<name>` and `.wh..wh..opq` whiteouts), and `planOciContainerBoot`.
- **Worker & Snapshot Primitives**: `createWorkerKernel`, `WorkerKernel`, `HostFsBridge`, `NinePDispatcher`, `createSnapshot`, `serializeSnapshot`, `deserializeSnapshot`, and `restoreSnapshot`.
- **100% MIT**: Contains only TypeScript SDK code and runtime interface definitions; no GPL binaries (`*.wasm`, `FEX*`) are bundled.

## Architecture & Entrypoints (Pure MIT)

- **Acyclic 3-package DAG**: `wasys` → `@wasys-dev/unkernel` → `@wasys-dev/core` (and `wasys` → `@wasys-dev/core`). All three packages are pure MIT with zero embedded GPL binaries.
- **Two entrypoints**:
  - **Drop-in Unkernel API**: `import { createKernel } from "@wasys-dev/unkernel"` or `import { createKernel } from "wasys/unkernel"` — defaults to the `wasys` backend (standard Linux `vmlinux.wasm` + `wafex`), with explicit `backend: "unkernel"` (`kwemu` + `unkernel.wasm`) switching.
  - **Full `wasys` SDK**: `import { createKernel } from "wasys"` (`wasys/node`, `wasys/web`, `wasys/core`).
- **Default architecture**: Both `fetchDistro()` and OCI pulls (`pullOciImage` / `createKernel({ oci })`) default to **`x86_64`**; pass `{ arch: "arm64" }` (or `"riscv64"`, `"arm32"`, `"riscv32"`) to override.
- **On-demand GPL asset loading**: `vmlinux.wasm`, `unkernel.wasm`, `virgl.mjs`, `virgl.wasm`, and `kwvk-naga.wasm` are resolved on demand via `@wasys-dev/core` `AssetResolver` (CDN default, self-hosted `baseUrl` override, `offline: true` mode, and SHA-256 verification).

```ts
import { createKernel } from "wasys/unkernel"; // or "@wasys-dev/unkernel"

const vm = await createKernel({
  backend: "wasys", // default; or "unkernel" for kwemu
  assets: { baseUrl: "https://assets.example.com/wasys/" }, // or { offline: true }
});
```

## Quick Start (Node.js)

```ts
import fs from "node:fs";
import * as runtime from "@wasys-dev/kernel";
import { createKernel, fetchDistro } from "wasys/node";

const vm = await createKernel({
  distro: await fetchDistro("alpine"),
  runtime,
  initcpio: fs.readFileSync("./initramfs.cpio"),
  onOutput: (bytes) => process.stdout.write(bytes),
});

vm.write("uname -a; poweroff\n");
const { code, kind } = await vm.exited;
```

With an optional distro architecture override:

```ts
const vm = await createKernel({
  distro: await fetchDistro("alpine", { arch: "arm64" }),
});
```

## Unkernel API Compatibility

| Unkernel API | `wasys` Equivalent | Notes |
|---|---|---|
| `createKernel(opts)` | `createKernel(opts)` | Drop-in options (`distro`, `mounts`, `display`, `sound`, `gpu`, `vk`, `vsock`, `net`, `onOutput`) + optional `runtime`, `initcpio`, `codeArena` |
| `fetchDistro(name, opts)` | `fetchDistro(name, opts)` | Defaults to `x86_64`; supports `{ arch: "arm64" \| "riscv64" \| ... }` |
| `nodeFs(dir)` / `MemFs` | `nodeFs(dir)` / `MemFs` | Same `HostFs` interface + `HostFsBridge` / `NinePDispatcher` |
| `openDisk` / `openHttpDisk` / `CowDisk` | `openDisk` / `openHttpDisk` / `CowDisk` | Range-backed CoW disks + `IdbStore` / `MemoryOverlayStore` |
| `WorkerKernel` / snapshots | `createWorkerKernel` / `createSnapshot` | Binary `"WSNP"` snapshot framing & overlay restore |
| OCI (`unoci`) & cross-arch ELFs | `extractTarLayerToFs` / `planBinaryExecution` | Native `.wasm` + 6 ELF ISAs via `wafex` |

## Host Mounts, OCI Pull & CodeArena Callbacks

### `createNodeHostFs` / `nodeFs` (Read-Only & Path-Confined)
```ts
import { createKernel, createNodeHostFs } from "wasys";

const vm = await createKernel({
  mounts: {
    "/work": createNodeHostFs("./work"),
    "/ro": createNodeHostFs("./fixtures", { readOnly: true }),
  },
});
```

### `pullOciImage` / `pullAndPrepareOci` / `createKernel({ oci })` (OCI Distribution v2)
```ts
import { createKernel, pullAndPrepareOci } from "wasys";

// Option 1: pull & customize before boot
const { pulled, kernelOptions } = await pullAndPrepareOci("alpine:3.21", {
  arch: "arm64",
});
const vm = await createKernel(kernelOptions);

// Option 2: pass `oci` directly to `createKernel`
const vm2 = await createKernel({ oci: "alpine:3.21" });
```

### Display, Input & WebWorker Bridge (`wasys/web`)
- `DisplayHost`: `onFrame(cb)` / `pushFrame(frame)` / `frame()` for browser `<canvas>` rendering.
- `InputHost`: `onEvent(cb)` / `drainEvents()` for keyboard, mouse, and wheel evdev events.
- `createWebWorkerTransport(worker)` + `createWorkerKernel(transport, opts)` (sanitizes non-cloneable callbacks automatically).
- See [examples/browser-display-input.mjs](examples/browser-display-input.mjs) and [examples/node-oci.mjs](examples/node-oci.mjs).

### `onWorkerMessage` & `vm.codeArena.stats`
```ts
const vm = await createKernel({
  codeArena: { enabled: true },
  onWorkerMessage: (provider, message) => {
    console.log(provider, message);
  },
});
// When `@wasys-dev/kernel` emits `code_cache_stats`, `vm.codeArena.stats` is updated automatically.
```

### Live `@wasys-dev/kernel` Device Bridges & `WorkerKernel` Parity
When `opts.runtime` (`KernelRuntimeModule`, e.g. `@wasys-dev/kernel`) is provided, `wasys` automatically bridges:
- **Filesystem (`fileSystemDevice`)**: `adaptHostFsToKernelFS(hostFs, readOnly)` translates `MemFs` / `nodeFs` into the `virtio-fs` `FS` contract.
- **Display & Input (`framebufferPlugin` + `inputDevice`)**: Framebuffer registrations and dirty-rect flushes push `DisplayFrame`s into `vm.display` (`vm.frame()` / `vm.display.onFrame()`), while `vm.evdev` (`key`, `mouseMove`, `mouseButton`, `wheel`) emits Linux `EV_KEY` / `EV_REL` / `SYN_REPORT` batches.
- **GPU & Sound (`gpuDevice` + `soundDevice`)**: `onFlush` updates `vm.gpu.stats().framesRendered` (and forwards pixels to `vm.display`), and `onPcm` feeds `vm.sound` / `opts.sound.onChunk`.
- **Vsock & Networking (`vsockDevice` + `ethernetNetwork`/`ethernetDevice`)**: `vm.vsock` (`connect`/`listen`) delegates to `vsockDevice` with buffered unread chunk delivery, and `ethernetNetwork()` is created and torn down cleanly for `ethernetDevice`.
- **Worker RPC (`WorkerKernel`)**: `createWorkerKernel` forwards `displayFrame`/`displayMode` events, `evdev` input events, `updateDisplaySize()`, `MemFs` mounts, and snapshots over `createWebWorkerTransport` or `createInProcessWorkerTransport`.
