# Wasys SDK design

**Status: proposal.** The v0.1.0 candidate exports `createKernel()`.
The proposed primary entry point is `createSystem()` from `wasys`.
Neither that function nor the `wasys/linux` subpath ships in this candidate.
For a runnable example, see [Run a command](../README.md#run-a-command).
The [migration plan](SDK-MIGRATION.md) describes the order of changes,
compatibility checks and conditions for publishing new packages.

## Available today

Use `createKernel()` from `wasys`, `wasys/node` or `wasys/web`. Applications
using the unkernel API can use the following import with the
[installed candidate](QUICKSTART.md).

```js
import { createKernel } from "wasys/unkernel";

const vm = await createKernel({ backend: "wasys", arch: "arm64" });
try {
  const result = await vm.exec("/bin/uname", ["-m"]);
  console.log(result.stdout.trim(), result.code); // aarch64 0
} finally {
  await vm.stop();
}
```

This example uses the unkernel-compatible API to boot the Wasys Linux
port with wafex. Selecting `backend: "unkernel"` instead requires the
separate unkernel image and uses kwemu. The import controls the interface.
The backend option controls which system boots.

## Proposed Wasys API

The following examples illustrate the design. They require future SDK work.

With the default Linux system, the host would get a handle with process
and filesystem services.

```ts
import { createSystem } from "wasys";

const os = await createSystem();
try {
  const result = await os.exec("/bin/echo", ["Hello, Wasys!"]);
  console.log(result.stdout);
} finally {
  await os.stop();
}
```

An application that needs a particular Linux user space could select it
explicitly. The Linux adapter would resolve the image and check its
architecture before boot. A distribution such as Alpine would require
a compatible image source.

```ts
import { createSystem } from "wasys";
import { linux } from "wasys/linux";

const os = await createSystem({
  system: linux({ distro: "alpine", arch: "x86_64" }),
  cpus: 4,
  memoryMiB: 2048,
});
try {
  console.log(await os.exec("/bin/uname", ["-m"]));
} finally {
  await os.stop();
}
```

## What a system must provide

The current [`KernelHandle`](../src/core/types.ts) assumes a command line,
processes, mounts and Linux-oriented devices. A kernel without POSIX
processes should still be able to boot, report its state and shut down.

The proposed shared `System` contract in `@wasys-dev/core` would expose
identity, capabilities, an `exited` promise, `stop()` and `stats()`. The
selected system would determine the additional services on the returned
handle. For example, a Linux handle would include `exec()` and `mount()`.
A system without a filesystem would omit mount operations. When the
system is selected at runtime, callers would check capabilities before
using optional services.

## Proposed source layout

Keep the SDK in one workspace while the interfaces evolve. The following
paths describe the intended organization. Only split out another npm
package when a component needs independent distribution or reuse.

| Location | Responsibility |
| --- | --- |
| `packages/core` | Shared lifecycle, capabilities, registry and asset resolution |
| `src/system` | Select a system, validate options and coordinate startup and shutdown |
| `src/systems/linux` | Linux boot, initramfs, processes and kernel-specific devices |
| `src/systems/unkernel` | Start the optional unkernel system with kwemu |
| `src/compat/unkernel` | Adapt existing unkernel callers to the selected system |
| `src/execution` | Route binaries to native Wasm or an appropriate translator |
| `src/images` | Resolve distributions, OCI images and filesystem inputs |
| `src/host`, `src/devices`, `src/storage` | Connect host resources to the selected system |

## Implementation and compatibility plan

1. **Define the common lifecycle.** Build on the [backend registry](../packages/core/src/registry.ts).
   Keep image formats, kernel command lines and POSIX operations in the
   adapters that understand them.
2. **Separate the adapters.** The Linux adapter would own Linux boot and
   process setup. The unkernel system adapter would boot its Linux image
   with kwemu. A separate compatibility module would translate unkernel
   API options and handles for callers using either system.
3. **Add the primary entry point.** Keep the existing `createKernel()`
   imports, option names and handle behavior. Preserve the meaning of
   `backend: "wasys"` for existing applications even if more systems become
   available. An alias alone would leave every system tied to `KernelHandle`.
4. **Verify both paths.** Exercise the default system and the optional
   unkernel system with their respective images. Check startup, command
   output, exit status and shutdown on Node.js and in a browser. Run
   existing compatibility clients unchanged and check that a caller cannot
   assume an unsupported service is available.

Resolve the system, bind devices and choose execution paths at startup.
The design must keep the generic JavaScript adapter out of individual
syscalls, address translations, TLB lookups and JIT block transfers.
Host I/O can still require JavaScript. See the
[execution paths](ARCHITECTURE.md#following-a-command-through-the-system)
for where these operations occur today.
