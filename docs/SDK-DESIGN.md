# Wasys SDK design

> Historical workspace documentation. For the published 0.1.0 package, see the [current quick start](QUICKSTART.md).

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

The example boots the Wasys Linux port with wafex. To use the fork's
own entry point, change the import to
`import { createKernel } from "@wasys-dev/unkernel"`. Keep both packages
installed for the Wasys backend. Both entry points accept an explicit
`backend: "unkernel"` to run kwemu with a separate unkernel image.

The two entry points have different selection rules in a few cases.

| Request | `wasys/unkernel` | `@wasys-dev/unkernel` |
| --- | --- | --- |
| Default installation, no overrides | Wasys | Wasys |
| Explicit `backend: "wasys"` | Wasys | Requires the Wasys adapter. Fails if unavailable. |
| `backend: "auto"` | Wasys | Prefers Wasys. Can use unkernel if the Wasys adapter is unavailable. |
| Recognized precompiled unkernel module, no backend option or environment override | Uses normal Wasys backend selection | Detects the module's unkernel ABI and selects unkernel |

Choose the backend explicitly when comparing results. See the
[Wasys router](../src/core/backend.ts) and the
[fork's router](https://github.com/wasys-dev/unkernel/blob/d5f9fcab82fe7eb6398e10beebe676a97e5ebdc0/js/core/wasys-backend.ts).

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

The SDK will use a monorepo with a private npm workspace root. Today the
root still publishes `wasys` and [packages/core](../packages/core) is its
only workspace. The target moves the public SDK to `packages/wasys`.
Applications continue to install the unscoped `wasys` package.

| Target workspace | Responsibilities and boundaries |
| --- | --- |
| `packages/wasys` | Public Node and web entry points, `createSystem()`, legacy `createKernel()`, `wasys/linux`, CLI launcher and host bindings. Keep `compat/unkernel` for client translation separate from `systems/unkernel` for optional kwemu startup. |
| `packages/core` | System contract, capabilities, shared registry and generic asset resolution. No SDK, Linux or host implementation dependencies. |
| `packages/linux` | Linux system factory, image and initramfs selection, process services and native Wasm or translated ELF execution. The kernel source and translator stay in their own repositories. |
| `packages/images` | Image descriptors, distribution and OCI resolution, architecture checks and provenance. Obtain bytes through an injected storage interface. |
| `packages/storage` | Host files, disks and persistence. Share the fork's existing implementations and isolate host-specific imports. |
| `packages/devices` | Device bindings and resource ownership for Node and web hosts. Reuse the fork's device modules. |
| `packages/cli` | Node-only command parsing, output and exit status. The launcher in `wasys` injects the SDK functions. The CLI never imports the facade back. |

The root owns the lockfile, build graph, release scripts, documentation,
examples and cross-package tests. Each workspace owns its source, public
exports, declarations and unit tests. Resolve dependencies by declared
package exports, including in tests of installed applications. Avoid
imports into another workspace's source tree or a sibling Git checkout.

### Dependency direction

The facade composes the Linux factory with the selected host, storage
and devices at startup. Linux can consume image descriptors and core
contracts without importing the facade. A future system can implement
the same core contract without depending on Linux. The CLI belongs only
in the executable entry point. Browser imports must stay free of Node
built-ins.

Keep the [existing required dependencies](ARCHITECTURE.md#how-wasys-shares-code-with-unkernel).
Any workspace that imports the fork SDK must declare it directly. Its
optional peer lookup of Wasys belongs to compatibility selection, never
to core initialization. Reuse one registry across entry points.

Workspace boundaries do not force new public npm names. Start new
internal workspaces as private packages. Compile their code and types
into the consuming distribution until they have a verified standalone
release. Keep shared core and fork modules external so the distribution
cannot embed a second registry. See the [packaging checks](SDK-MIGRATION.md#move-the-sdk-into-workspaces).

## Implementation and compatibility plan

1. **Define the common lifecycle.** Build on the [backend registry](../packages/core/src/registry.ts).
   Keep image formats, kernel command lines and POSIX operations in the
   adapters that understand them.
2. **Separate the adapters.** The Linux adapter would own Linux boot and
   process setup. The unkernel system adapter would boot its Linux image
   with kwemu. A separate compatibility module would translate unkernel
   API options and handles for callers using either system. Keep the
   [three-package dependency graph](ARCHITECTURE.md#how-wasys-shares-code-with-unkernel)
   intact. Prefer extending the fork's exports over maintaining parallel
   copies of upstream device or storage code in Wasys.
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
