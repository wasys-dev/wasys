# @wasys-dev/core

Pure-MIT shared core for `wasys` and `@wasys-dev/unkernel`:

- Cross-bundle singleton backend registry (`globalThis[Symbol.for("@wasys-dev/core/registry/v1")]`)
- `BackendAdapter` contract for switching between `wasys` (standard Linux + `wafex`) and `unkernel` (`kwemu` + `unkernel.wasm`)
- On-demand `AssetResolver` with SHA-256 verification, custom `baseUrl` / self-hosted overrides, local optional package probing, and persistent caching — keeping GPL kernel/renderer binaries out of MIT JS packages.
