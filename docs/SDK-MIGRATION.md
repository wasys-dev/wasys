# Migrating to a system-oriented Wasys SDK

> Historical workspace documentation. For the published 0.1.0 package, see the [current quick start](QUICKSTART.md).

**Planning document.** The [SDK design](SDK-DESIGN.md) describes the intended
API. The [quick start](QUICKSTART.md) describes what runs today. P0 through
P3 indicate engineering milestones. Release dates depend on the checks below.
The v0.1.0 candidate keeps its existing imports, seven-package installation
and asset names.

The first useful result should be an application that boots Linux with
`createSystem()` and runs alongside an unchanged `createKernel()` client.
That result needs a working Linux adapter and a small shared lifecycle.
It need not wait for a package rename or a second kernel port.

| Milestone | Work that can start in parallel | Condition for advancing |
| --- | --- | --- |
| P0 | Capture existing clients and define the shared lifecycle | A Linux handle retains its services and a minimal system can omit them |
| P1 | Extract the Linux boot path, isolate compatibility code and move host bindings | The Linux path works through the old API on both hosts |
| P2 | Add the typed entry point and migrate the SDK to workspaces in separate changes | Old and new clients run against one implementation from installed tarballs |
| P3 | Exercise the optional unkernel system and plan a non-Linux port | Each claimed combination has independent execution evidence |

The Linux boot path is the dependency for the first new API. Preserve
the [required SDK dependencies](ARCHITECTURE.md#how-wasys-shares-code-with-unkernel)
throughout the migration. A package rename or a new kernel can ship
independently.

## Starting point

At [4a71a7d](https://github.com/wasys-dev/wasys/tree/4a71a7d2a59f2612e74686d636538cf14e510a0d), the root
package depends on both `@wasys-dev/core` and `@wasys-dev/unkernel`.
Choosing the Wasys backend still loads code from the unkernel package.
The separate unkernel image and kwemu are optional.

| Where the SDK refers to unkernel internals | Files | Examples |
| --- | ---: | --- |
| `src/core` | 16 | Runtime adapter, network, filesystem, worker protocol and public types |
| `src/node` | 9 | CPU worker, disks, CLI imports and host platform |
| `src/web` | 6 | Browser workers, OPFS and devices |
| Top level of `src` | 3 | CLI, Node and browser entry points |

The corresponding installed SDK contained references in 27 JavaScript
files and 31 TypeScript declaration files. These sets overlap. The seven
modules with references only in their declaration output were `cli`,
`core/devices`, `core/types`, `core/worker-protocol`, `core/worker-serve`,
`node/cpu` and `web/cpu`. A successful JavaScript boot alone would miss
those dependencies.

Reproduce the inventory from the SDK checkout and an unpacked installation.
Set `INSTALL` to the directory containing the consumer's `node_modules`.

```sh
pattern='@wasys-dev/unkernel/[^/"]+/internals'
git grep -lE "$pattern" 4a71a7d -- 'src/*.ts'
rg -l --no-ignore -g '*.js' "$pattern" "$INSTALL/node_modules/wasys/dist"
rg -l --no-ignore -g '*.d.ts' "$pattern" "$INSTALL/node_modules/wasys/dist"
```

The fork deliberately exposes `core/internals`, `node/internals` and
`web/internals` as package subpaths. The inventory measures exposure to
upstream interface changes. Use it to find duplicate implementations and
fragile contracts. A lower file count alone says little about either.
Check dynamic imports, worker URLs and re-exported types as well.

## P0. Define the system contract and preserve clients

**Outcome.** A host can observe startup, capabilities and termination
without requiring every system to implement Linux processes and mounts.

1. Record the current exports and compile small consumers of `wasys`,
   `wasys/node`, `wasys/web`, `wasys/core` and `wasys/unkernel` from an
   installed package. Include the worker overloads and CLI. Preserve
   [backend selection](../src/core/backend.ts) for `createKernel()`. Resolve
   the explicit option, then `WASYS_BACKEND` where available, then the registry
   default. Today `auto` selects `wasys` on the Wasys entry points. Test
   the [fork's selection rules](SDK-DESIGN.md#available-today) separately
   with a consumer importing `@wasys-dev/unkernel`. Unknown names must fail
   clearly.
2. Add a minimal, typed system contract alongside the existing
   [backend registry](../packages/core/src/registry.ts). Keep identity,
   capabilities, `exited`, `stop()` and `stats()` in the common contract.
   The Linux implementation supplies process, filesystem, network and
   terminal services. Expose only capabilities available for the actual
   image, host and boot options. A list of architectures supported by a
   translator does not establish which images are installed.
3. Specify ownership. A failed boot releases the workers and handles it
   acquired. A caller retains ownership of borrowed resources. Repeated
   stop requests converge on a single terminal outcome. Preserve the
   distinction between a host stop, a kernel halt and a process exit.
4. Keep the existing registry symbol and adapter contract usable by
   installed clients. Introduce a versioned contract if incompatible
   changes become necessary. Reject incompatible registrations before boot.

**Exit check.** Old consumers compile and run unchanged. A minimal adapter
can start and stop without dummy POSIX methods. Type checks reject
`exec()` on a generic handle until the caller establishes process support.
This fixture checks the contract only. Linux remains the real boot test.

## P1. Isolate Linux boot and reuse the fork's SDK

Start with one complete path through the current API. Move Linux startup
out of the generic routing code behind an internal adapter, then run
`uname -m`, a shell pipeline and shutdown from both host environments.
Keep the existing Node and browser exports throughout the move.

| Workstream | First change | Evidence before switching callers |
| --- | --- | --- |
| Linux | Isolate kernel and initramfs selection from `src/core/backend.ts`. Stage the adapter in `src/systems/linux` for the move to `packages/linux`. | Both bundled images boot with the expected architecture. A missing image fails without starting an unrelated backend. |
| Execution and images | Split binary routing from distribution, OCI and base image resolution. Keep the translator's software address space in wafex. | A native Linux/Wasm program and a translated ELF run in one boot. Image selection leaves the kernel unchanged. |
| Compatibility | Place option and handle translation in `src/compat/unkernel`. Limit `src/systems/unkernel` to starting the separate unkernel system. | The same compatibility client runs on Wasys. An explicit unkernel selection exercises kwemu with its own image. |
| Host and devices | Separate Node and web bindings. Keep CPU worker startup, device setup and transferable resources in the appropriate host modules. | Browser imports load without Node built-ins. Worker startup errors, terminal I/O, mounted files and shutdown work from installed artifacts. |

### Remove duplicate implementations

1. Compare each Wasys implementation with the MIT-licensed module in the
   fork. Start with host I/O, disks, network and devices. Reuse an existing
   export when behavior matches. If a symbol is missing, prefer a small
   additive export in the fork. Retain attribution and check the license
   of the actual source and dependencies before reuse.
2. Keep Wasys-specific behavior in a narrow adapter. For example, reuse
   disk helpers while keeping Linux boot image selection in Wasys. Avoid
   direct imports from a sibling checkout. Keep compiler and build paths
   configurable so a standalone clone can use installed packages.
3. Switch one consumer at a time. Compare the old and new behavior, then
   remove the duplicate implementation. Preserve public names, object
   identity, conditional exports and worker message formats. Compile an
   installed TypeScript consumer as well as running its JavaScript.

**Exit check.** The default installation still includes the fork SDK and
boots without fetching the unkernel image. The compatibility clients
still work. Shared features have one maintained implementation and any
remaining divergence has a documented Wasys-specific reason.

### Following upstream

Maintain `wasys-dev/unkernel` as a fork of `pithings/unkernel`. Keep changes
to existing upstream files small. Prefer separate export modules, backend
selection hooks, asset resolution and packaging changes. Keep Wasys system
orchestration, Linux port changes and wafex development in their own
repositories.

Run this preflight in a clean **fork checkout** on the intended integration
commit, with `origin` pointing to the fork and `upstream` to pithings.
Repeat it when upstream advances and before integrating fork changes.

```sh
git fetch upstream main:refs/remotes/upstream/main
git rev-parse HEAD upstream/main
git rev-list --left-right --count upstream/main...HEAD
git diff --stat upstream/main...HEAD
git merge-tree --write-tree HEAD upstream/main
```

The first count is upstream-only commits and the second is fork-only
commits. The diff shows changes on the fork since the common ancestor.
The last command checks a merge without moving the branch or updating
the checkout. A clean merge can still change behavior.

When there are upstream commits to absorb, integrate the recorded upstream
revision on a separate branch. Review overlapping SDK and packaging
changes, remove patches superseded upstream and preserve the upstream
history. Test before updating the fork version consumed by Wasys.

- Build the fork's TypeScript package and run its backend-switch tests.
  Build and test Core and Wasys. Inspect the installed dependency graph,
  the shared registry and both Node and browser exports.
- Exercise both compatibility imports against Wasys with explicit arm64
  and the default x86_64 image. Check that Wasys keeps x86_64 as the
  default for distro and OCI image selection. Use arm64 for comparison
  with upstream. Test a real unkernel image with `backend: "unkernel"` in a
  separate run. Report missing images or skipped boots as unverified.
- Confirm that the three MIT SDK archives exclude GPL binaries. Verify
  offline and self-hosted asset loading. Keep matching asset hashes and
  source records with the candidate.

Record both input revisions, the tested merge, the package version and
the results. Keep the previous verified dependency set if a check fails.
These steps describe the maintainer workflow. They do not enable automatic
merges into the release branch.

## P2. Introduce the primary API and migrate distribution

### API first

Expose `createSystem()` from `wasys` and the Linux factory from
`wasys/linux` after the P0 contract and P1 Linux path work together.
The no-argument form should select the documented Linux default and
return a typed Linux handle. An explicit factory determines the handle
type. A dynamically selected system exposes only the shared contract
until capabilities have been checked.

Keep legacy backend resolution inside the compatibility path. An
explicit system must never silently change because of a legacy environment
override. Reject conflicting system and backend selectors. Keep unresolved
distribution names and unsupported device requests visible to the caller.

**Exit check.** Run the [proposed examples](SDK-DESIGN.md#proposed-wasys-api)
from installed packages with a pinned image source. Test the default
without network access and the explicit Linux example with its configured
distribution. Keep the existing compatibility example in the same suite.
Only then make the new API the first runnable example in the README.

### Move the SDK into workspaces

Use the [target layout](SDK-DESIGN.md#proposed-source-layout). The P1
paths are intermediate locations. Keep the API change, source moves
and any npm publication changes independently reversible.

1. **Make builds portable.** Resolve external inputs from explicit
   options, environment or a pinned manifest. A clean clone must build
   with its declared inputs outside the maintainers' directory layout.
   Record revisions and digests. Keep fork updates in the
   [upstream workflow](#following-upstream).
2. **Move the facade.** In one change make the root private, move the
   public manifest, source and output to `packages/wasys`, and update
   the lockfile, build scripts, tests, examples and release staging.
   Keep `packages/core` in place. Pack the SDK from its workspace with
   its README, license and notices. Preserve the `wasys` executable,
   conditional exports, types and worker URLs. Verify the existing
   public surface before splitting the implementation.
3. **Extract one dependency at a time.** Move images, storage, devices,
   Linux and CLI into their own workspaces. The facade composes them.
   Test Node and browser paths affected by each move. The exported
   Linux factory and default startup must share one implementation.
   Leave the upstream fork, kernel, toolchains, wafex and runtime
   assets outside the SDK tree.
4. **Check the installation.** Compare tarball inventories and install
   offline outside the workspace. Check JavaScript, declarations, worker
   entry points and the CLI for checkout paths, workspace links,
   unresolved private imports and undeclared dependencies. Verify that
   old and new clients see one registry. Run the [acceptance checks](#acceptance-and-rollback)
   before switching the release build. On failure, retain the previous
   packaging path and matching artifacts.

### Package changes are separate releases

Names below omit the `@wasys-dev/` prefix except for the unscoped root.
New names are proposals. Check namespace availability and ownership
before committing consumers to a rename.

| Current package or component | Proposed destination | Condition |
| --- | --- | --- |
| `wasys` | Publish the unscoped SDK and CLI from `packages/wasys`, add `wasys/linux` | Preserve current imports and the executable. |
| Linux adapter, images, storage, devices and CLI | Private SDK workspaces initially | Publish individually when consumers need independent installation. Verify the standalone package before making it a runtime dependency. |
| `core` | Keep registry, lifecycle and generic asset resolution | Move backend-specific defaults and release pins to the relevant adapters while retaining legacy exports. |
| `unkernel` | Keep the fork as a required SDK dependency | Track upstream updates and reuse its MIT exports. Load the separate Linux/kwemu image only when selected. |
| `kernel` | `linux-runtime` | Preserve the old package as a forwarding entry during migration. |
| `kernel-assets` | Consider `linux-assets` | Rename only when the resolver, mirrors and offline installer support both names. Keep one verified copy of each kernel. |
| `bytes`, `base-assets` | Keep existing names | Keep byte utilities separate from architecture-specific filesystem images. |
| wafex | Keep in the matched image initially | Offer a standalone package only with a versioned runtime ABI and verified image compatibility. |
| unkernel images, code arena and web devices | Retain separate asset descriptors and host modules | Resolve only the selected system's required assets. Do not require optional images in the default kit. |

Move the runtime before moving asset names. For the runtime transition,
publish and verify the new implementation first. Forward old imports
to that same implementation, including `./code-arena`, `./plugin`,
`./ninep` and `./ninep/node`. Preserve conditional exports, declarations
and package metadata lookups. Exercise mixed old and new callers in one
process to detect duplicate runtimes and registries.

Change the [packager](../scripts/pack-release.mjs),
[browser import map](../scripts/serve-installed.mjs),
[installation verifier](../scripts/verify-installed.mjs), SDK peer
dependencies and [asset defaults](../packages/core/src/assets.ts) as a
coordinated set. The packager currently rewrites an asset URL in compiled
JavaScript. Replace that substitution with explicit manifest data before
changing the URL layout. Keep old asset keys resolvable. A digest mismatch
must fail even when an alternate mirror or legacy name is available.
Record artifact hashes, source revisions, build inputs, licenses and
corresponding source materials for each candidate.

## P3. Demonstrate portability

Use an actual unkernel image with kwemu as the second system. Verify its
startup and shutdown independently of source-level API compatibility.
Both existing systems use Linux. A non-Linux port remains a separate
milestone requiring its own kernel, user ABI, boot assets and real workload.
Only claim support for combinations that have passed the checks below.

## Acceptance and rollback

| Area | Required evidence for each affected path |
| --- | --- |
| Installation | Clean offline install outside the checkout, strict TypeScript consumer, CLI and browser import map. Exercise old and new package names during transitions. |
| Execution | Pin SDK, image, kernel, translator and host versions. Run both Wasys images on Node and Chrome, two cold boots per combination. Check native and translated programs, exit codes, pipes, signals and child reaping. |
| Lifecycle | Observe worker drain after host stop. Separately request Linux shutdown and inspect the terminal reason. Force a failed boot and confirm cleanup before retry. |
| Compatibility | Record results for unchanged clients and the actual backend used. Separate fixture-only tests and configuration changes from full application runs. |
| Performance | Compare the same workload before and after each change on the same host and assets. Record three-run medians for cold boot, warm exec, pipes, fork and steady-state syscalls. Record any changed configuration. |

Keep generic adapter selection at startup and binding. Reject any change
that routes each syscall, memory access, TLB lookup or JIT transfer through
a generic JavaScript dispatcher. Investigate measurable regressions before
switching defaults.

Land contract changes, adapter moves, default switches and package
renames independently. If a check fails, keep the last verified default
and restore the matching SDK, manifest and assets together. Retain
published artifacts and correct them with a new version. Do not rewrite
release history or silently substitute a different execution backend.
