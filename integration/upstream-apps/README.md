# Upstream Python and Node app coverage

This harness stages one shared Alpine 3.21.3 x86-64 initramfs and can boot it with the pinned upstream `pithings/unkernel` Node API at `3aa13b15fb25da369d3ce861cd1b6f6ae491624d` (ABI 9, `CONFIG_WASM_X86=y`). The guard and thunk baseline are both disabled. The runner imports no Wafex or FEX runtime.

## Profile modes

The default runtime manifest mode is `external-coverage`. It runs these three profiles, each backed by the exact external archive and linked kernel artifact from `wasys-dev/kwfex` run `52721160423`:

| Profile | CPU archive artifact | Kernel artifact | CPUs / worker |
|---|---|---|---|
| `UP64` | UP library from artifact `18229050378` | kernel64 from artifact `18229420799` | 1 / inline |
| `UP32` | UP library from artifact `18229050378` | kernel32 from artifact `18229420799` | 1 / inline |
| `SMP32` | SMP library from artifact `18229050378` | SMP kernel32 from artifact `18229420799` | 2 / upstream worker |

These are three external archive/kernel variants. `UP64` versus `UP32` is not a stock-versus-external comparison. The schema keeps an optional `stock-comparison` mode separate; that mode requires a separately supplied stock-linked profile before it can run.

## Rootfs staging

CI downloads Z3’s verified shared-rootfs artifact from `wasys#39 @ f95aa203c72b21c4af332d4f66c79f3ec852d3ca`, run `52726872617`, artifact `18229024819`. The base CPIO must match SHA-256 `345cbadaaafbfd519124a804b56741316db789641fc39607a5359b3f8e9b41a8`. The pinned Z3 stager overlays only `/init` and `/opt/c3-upstream-apps/*`, passes `--add-dev-console`, and records fresh loader/ISA provenance. The overlay does not write through `/proc` entries. Guest init mounts procfs before checking `/etc/mtab`; `/dev/console` and `/dev/null` are required before launching npm.

## Workloads and shutdown oracle

One guest boot runs cold and warm Python, `npm -v`, and Node phases. Python verifies x86-64, imports, a deterministic sum, SHA-256, JSON, and zlib. Node verifies x64, a real local module import, the same arithmetic and SHA-256, JSON, and zlib. Each phase emits a marker.

Acceptance requires the upstream exit tuple exactly `{code: 0, kind: "halt", reason: "halt"}`, `C3_GUEST_POWERDOWN`, `C3_APP_RESULT=PASS`, and cold plus warm markers from Python, npm, and Node. A host child that does not exit naturally with code 0 also fails. Wasys external slot counts are marked not applicable because this upstream-only runner does not load a Wasys/Wafex/FEX runtime.

## GitHub Actions use

The PR workflow runs contract checks and stages the shared rootfs; it does not claim guest execution. A `workflow_dispatch` with `live_boot: true` downloads the pinned `unkernel` source and the two official `kwfex` artifacts, verifies all three kernel SHA-256 values, then boots UP64, UP32, and SMP32. That cross-repository download requires the `KWFEX_ACTIONS_READ_TOKEN` repository secret with Actions artifact read access to `wasys-dev/kwfex`. If a live boot is explicitly requested without the secret, the live job fails at its credential check. A skipped live job is not execution evidence.

The runner prints one JSON result per profile and writes serial/host logs plus `run-report.json`. It records wall time as an observation only; this harness makes no performance claim.
