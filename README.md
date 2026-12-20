# wasys

Run Linux programs in Node.js and the browser. The default backend boots a Linux kernel compiled to WebAssembly. Native Wasm processes use the Linux port directly. The wafex translator runs Linux ELF programs from other CPU architectures.

**v0.1.0 is a local release candidate.** The offline kit includes x86_64 and arm64 BusyBox images. It is intended for evaluation with trusted programs. See the [known failures](docs/V0.1.0-CANDIDATE.md) before relying on a workload.

## Run a command

After [installing the seven packages](docs/QUICKSTART.md), save this example as `hello.mjs` in the installation directory.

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

Use `arch: "x86_64"` for the other image. For a browser example, the [quick start](docs/QUICKSTART.md) shows how to serve the installed packages over loopback with the required headers and worker imports.

## Packages and backends

- `wasys/node` and `wasys/web` expose the SDK for each host. `wasys/unkernel` and `@wasys-dev/unkernel` provide compatibility entry points. Check behavior with the specific devices and workload you use.
- The default backend uses `vmlinux.wasm` and wafex. The optional `backend: "unkernel"` uses a separately supplied unkernel image and kwemu. Both systems run Linux processes.
- The SDK can mount files, open disks, handle OCI layers and work with worker-based kernels. A distro download needs its own compatible index or image. The packaged BusyBox examples use local assets.
- To serve assets yourself, pin their hashes using a trusted manifest. See [asset integrity](docs/QUICKSTART.md#self-hosted-assets).
- The SDK license is MIT. Linux, BusyBox, libraries and other components have separate terms. See the [repository and license map](docs/ECOSYSTEM.md).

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
