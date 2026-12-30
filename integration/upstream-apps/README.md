# Upstream Python and Node app acceptance

This lane compares one stock upstream x86-64 kernel/archive with `KWEMU (UP)` and `KWEMU_SMP (atomics)` from the official upstream build. It boots the same staged Alpine rootfs CPIO for all three profiles. The required order is stock first, then UP, then SMP. The baseline has both guard and thunk disabled. The only CPU implementation imported by the runner is the pinned upstream `pithings/unkernel` Node API at `3aa13b15fb25da369d3ce861cd1b6f6ae491624d`; this harness does not import Wafex or FEX.

## Z3 staging interface

Z3 published the rootfs and loader contract in Wasys Draft PR [#39](https://github.com/wasys-dev/wasys/pull/39), head `937b37fc53e4e04b2067cc8c3bf59d9ef649b366`. Its interface accepts an Alpine x86-64 rootfs directory or archive and overlays, then writes a shared `newc` image plus schema-version-2 provenance and an ELF64/loader proof. This lane checks out that exact source revision in CI while PR #39 remains separate.

The app image is built once in Actions from Alpine 3.21.3 for `linux/amd64`. It includes Python 3, Node, npm, and `/init`. Z3’s stager verifies `/usr/bin/python3`, `/usr/bin/node`, `/usr/bin/npm`, `libz`, all ELF machines, and the x86-64 musl loader. The CPIO and its provenance digest are then reused unchanged for every kernel profile.

## Workloads and shutdown oracle

`/init` runs a cold and then a warm invocation of each workload in the same guest boot. Python checks x86-64, imports, a deterministic sum, SHA-256, JSON round-trip, and zlib round-trip. npm runs `npm -v` in both phases. Node checks x86-64, an actual local ES module import, the same deterministic sum and SHA-256, JSON, and zlib. Every workload emits a phase-tagged marker; a missing or failed marker makes the guest result fail.

The host runner calls the upstream `createKernel` API directly with the profile kernel and the shared CPIO. It records the actual `KernelHandle.exited` code, reason, and kind, requires a clean guest poweroff and explicit guest powerdown marker, and requires the host process to exit naturally. The SMP profile uses the upstream worker API. Wasys external slot counters are marked not applicable because no Wasys/Wafex/FEX runtime is loaded; upstream JIT counters are recorded separately. A referenced worker or timer that remains alive after `KernelHandle.exited` keeps the child process open and fails the host-process oracle.

The runtime manifest consumed by `run.mjs` must match `manifest.schema.json`. It records SHA-256 values for the rootfs, each kernel, and each archive, plus separate source repository, Actions run ID, artifact ID/name, and source commit for each kernel and archive (they can come from different Actions artifacts). The runner rejects missing profiles, changed hashes, loader-proof mismatches, non-x86-64 targets, or enabled guard/thunk settings. It does not substitute a profile or retry a failed boot.

When the official stock and external bundles have been made accessible to the Wasys Actions workflow, run inside Actions with:

```sh
C3_UNKERNEL_NODE_ENTRY="$GITHUB_WORKSPACE/vendor/unkernel/js/node.ts" \
  node integration/upstream-apps/run.mjs "$RUNNER_TEMP/run-manifest.json" "$RUNNER_TEMP/upstream-app-results"
```

This runner prints one JSON result per profile and writes full serial/host logs plus `run-report.json`. It records wall time as an observation only; no performance conclusion is made by this harness.

## Current live-run dependencies

The official `kwfex#44` run `52721160423` is building head `37096cd056ac4040ec8dd4d70ff7c4178e9e3067`. Its UP/SMP Linux artifact is `18229420799`, with Actions artifact digest `sha256:706e06babd7095d28ff6988d3cbe91f143c1c8ab86c1e84d0721d52851f13099`; its CPU archive artifact is `18229050378`, digest `sha256:671d0617b9e082ec53bf0ef679187ef8e8576690e0e2cb1fdccc7e9dfdd14f0b`. The Linux job passed, while the run's x86 regression job was still in progress at the last check. These artifacts provide the external UP/SMP inputs but not the required stock profile. No cross-repository Actions-read credential is configured for Wasys, and this lane does not claim those files can be fetched automatically. Live acceptance remains blocked on a stock bundle and an authorized artifact-access handoff; the contract/rootfs Actions job does not claim a guest run.
