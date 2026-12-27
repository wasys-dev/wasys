> **0.1.0 packaging update** · The public candidate exposes only [wasys/unkernel](release/wasys/README.md). The repository root is a private development workspace. The broader SDK examples below describe the development tree. See the [package checks](integration/README.md) for the release scope.

# wasys

**Wasys is a WebAssembly-based operating system platform for Node.js and browsers.** Its first kernel is a Linux port compiled to WebAssembly. You can run programs built for Linux on Wasm directly, or run x86_64 and arm64 Linux executables through the wafex binary translator.

The `wasys` npm package gives host applications a JavaScript SDK and CLI to boot the system, run programs and manage resources. The [architecture guide](https://github.com/wasys-dev/wasys/blob/main/docs/ARCHITECTURE.md) explains how the kernel, user space and host fit together, and where future kernels could plug in.

**v0.1.0 is a local release candidate.** The offline kit includes x86_64 and arm64 BusyBox images. It is intended for evaluation with trusted programs. See the [known failures](https://github.com/wasys-dev/wasys/blob/main/docs/V0.1.0-CANDIDATE.md) before relying on a workload.

## Which API should I use?

Use `createKernel()` in the v0.1.0 candidate. Existing unkernel applications can import it from `wasys/unkernel` while running the default Wasys system.

The [SDK design](https://github.com/wasys-dev/wasys/blob/main/docs/SDK-DESIGN.md) proposes `createSystem()` as the main entry point for new Wasys applications. It would let an application select a whole system while keeping `createKernel()` available to existing callers. The candidate does not export `createSystem()`.

## Run a command

After [installing the seven packages](https://github.com/wasys-dev/wasys/blob/main/docs/QUICKSTART.md), save this example as `uname.mjs` in the installation directory.

```js
import { createKernel } from "wasys/node";

const vm = await createKernel({ arch: "arm64" });
try {
  const result = await vm.exec("/bin/uname", ["-m"]);
  console.log(result.stdout.trim(), result.code); // aarch64 0
} finally {
  await vm.stop();
}
```

Use `arch: "x86_64"` for the other image. For a browser example, the [quick start](https://github.com/wasys-dev/wasys/blob/main/docs/QUICKSTART.md) shows how to serve the installed packages over loopback with the required headers and worker imports.

## Packages and backends

- `wasys/node` and `wasys/web` expose the SDK for each host. The `wasys/unkernel` compatibility entry point keeps the same default backend.
- The default `wasys` backend uses `vmlinux.wasm` and wafex. Selecting `backend: "unkernel"` uses the adapter from `@wasys-dev/unkernel`, a separately supplied unkernel image and kwemu. Both backends run Linux processes. Check device and workload support on the backend you intend to deploy.
- The SDK can mount files, open disks, handle OCI layers and work with worker-based kernels. A distro download needs its own compatible index or image. The packaged BusyBox examples use local assets.
- To serve assets yourself, pin their hashes using a trusted manifest. See [asset integrity](https://github.com/wasys-dev/wasys/blob/main/docs/QUICKSTART.md#self-hosted-assets).
- The SDK license is MIT. Linux, BusyBox, libraries and other components have separate terms. See the [repository and license map](https://github.com/wasys-dev/wasys/blob/main/docs/ECOSYSTEM.md).

## Unkernel API Compatibility

| Unkernel API | `wasys` Equivalent | Notes |
|---|---|---|
| `createKernel(opts)` | `createKernel(opts)` | Options vary by backend. Supported fields include (`distro`, `mounts`, `display`, `sound`, `gpu`, `vk`, `vsock`, `net`, `onOutput`) + optional `runtime`, `initcpio`, `codeArena` |
| `fetchDistro(name, opts)` | `fetchDistro(name, opts)` | Defaults to `x86_64`; supports `{ arch: "arm64" \| "riscv64" \| ... }` |
| `nodeFs(dir)` / `MemFs` | `nodeFs(dir)` / `MemFs` | Same `HostFs` interface + `HostFsBridge` / `NinePDispatcher` |
| `openDisk` / `openHttpDisk` / `CowDisk` | `openDisk` / `openHttpDisk` / `CowDisk` | Range-backed CoW disks + `IdbStore` / `MemoryOverlayStore` |
| `WorkerKernel` / snapshots | `createWorkerKernel` / `createSnapshot` | Binary `"WSNP"` snapshot framing & overlay restore |
| OCI (`unoci`) & cross-arch ELFs | `extractTarLayerToFs` / `planBinaryExecution` | Native Wasm and ELF routing. The candidate includes x86_64 and arm64 base images. |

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
- See [examples/browser-display-input.mjs](https://github.com/wasys-dev/wasys/blob/main/examples/browser-display-input.mjs) and [examples/node-oci.mjs](https://github.com/wasys-dev/wasys/blob/main/examples/node-oci.mjs).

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
