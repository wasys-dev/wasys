# wasys

**Linux on WebAssembly SDK** — an MIT-licensed, zero-runtime-dependency TypeScript SDK whose public API is closely aligned with [`unkernel`](https://github.com/pithings/unkernel) for seamless developer migration, while unlocking `wasys` extensions including **multi-architecture Wasm JIT** (`arm64`, `arm32`, `riscv64`, `riscv32`, `x86_64`, `x86_32`), **`@wasys-dev/code-arena`**, and **`@wasys-dev/web-devices`**.

## License & Architecture

- **`wasys` is 100% MIT-licensed.** It contains **zero GPL kernel source code**.
- Kernel binaries (`vmlinux.wasm`) or `@wasys-dev/kernel` are loaded dynamically at runtime via `kernel: KernelSource` (URL, file path, `Uint8Array`, or `WebAssembly.Module`), keeping clean separation between the MIT SDK and GPLv2 kernel artifacts.

## Quick Start (Node.js)

```ts
import { createKernel, nodeFs, directBackend } from "wasys";

// Unkernel-compatible kernel API
const vm = await createKernel({
  kernel: "/path/to/vmlinux.wasm",
  memoryMiB: 256,
  net: directBackend(),
  mounts: {
    "/mnt/project": nodeFs("./my-project"),
  },
});

vm.onOutput((bytes) => process.stdout.write(bytes));
await vm.stop();
```

### Multi-Architecture Wasm JIT (ARM64 / RISC-V / ARM32 / x86_64)

```ts
import { createKernel } from "wasys";

const vm = await createKernel({
  arch: "arm64",
});

const res = await vm.exec("/path/to/hello-arm64.elf");
console.log(res.code, res.stdout);
await vm.stop();
```

## Unkernel ↔ `wasys` API Compatibility

| Feature | `unkernel` | `wasys` | Notes |
| --- | --- | --- | --- |
| Entry points | `unkernel`, `unkernel/node`, `unkernel/web` | `wasys`, `wasys/node`, `wasys/web` | Conditional exports (`node` / `default`) |
| Boot VM | `createKernel(opts)` | `createKernel(opts)` | Adds optional `arch`, `multiArch`, `codeArena`, `webDevices` |
| Kernel loading | `loadKernelModule`, `loadBytes`, `BootError` | `loadKernelModule`, `loadBytes`, `BootError` | Identical signatures |
| Feature probe | `checkSupport()` | `checkSupport()` | Probes Wasm, SAB, Memory64, SIMD128, tail-call |
| Process exec | `vm.exec(file, args, opts)` | `vm.exec(file, args, opts)` | Supports `encoding: "utf8" \| "buffer"` |
| Process spawn | `vm.spawn(file, args, opts)` | `vm.spawn(file, args, opts)` | Supports `Pty` and `pty: false` (`Subprocess`) |
| Console stream | `vm.output`, `vm.onOutput`, `vm.write`, `vm.resize` | `vm.output`, `vm.onOutput`, `vm.write`, `vm.resize` | Drop-in compatible |
| Host FS mounts | `nodeFs`, `vm.mount(path, fs)`, `vm.umount(path)` | `nodeFs`, `MemFs`, `vm.mount(path, fs)`, `vm.umount(path)` | Identical `HostFs` contract |
| Disks | `openDisk(path)`, `openDataDisk`, `openHttpDisk` | `openDisk(path)`, `openDataDisk`, `openHttpDisk` | BlockDevice interface |
| Networking | `directBackend()`, `wispBackend()`, `policyBackend()` | `directBackend()`, `wispBackend()`, `policyBackend()` | Identical signatures |
| Devices | `vm.display`, `vm.evdev`, `vm.sound`, `vm.frame()` | `vm.display`, `vm.evdev`, `vm.sound`, `vm.frame()` | Optional `@wasys-dev/web-devices` bridge |
| Lifecycle | `vm.exited`, `vm.stop()`, `vm.stats()` | `vm.exited`, `vm.stop()`, `vm.stats()` | Identical `ExitResult` & `InstanceStats` |

## Browser Usage

```ts
import { createKernel, checkSupport, openHttpDisk } from "wasys/web";

const support = checkSupport();
if (support.wasm && support.memory64 && support.tailCall) {
  const vm = await createKernel({
    kernel: "/assets/vmlinux.wasm",
    display: { width: 800, height: 600 },
    disks: [openHttpDisk("/assets/rootfs.erofs", { sizeBytes: 64 * 1024 * 1024 })],
  });
}
```

## Examples

- [examples/node-basic.mjs](examples/node-basic.mjs) — `createKernel`, `MemFs`, `vm.mount`, `vm.stats`, `vm.stop`
- [examples/node-multiarch.mjs](examples/node-multiarch.mjs) — Run `arm64`, `arm32`, `riscv64`, or `riscv32` Linux ELFs on Wasm64 JIT
- [examples/browser-demo.html](examples/browser-demo.html) — Browser `wasys/web` + VirtIO Display/Input/Sound integration

## License

MIT — see [LICENSE](LICENSE).
