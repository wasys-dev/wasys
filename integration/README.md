# Testing the SDK candidate

The private root manages `packages/wasys` and `packages/core` through npm workspaces. The only public application entry in `packages/wasys` is `@wasys-dev/wasys/unkernel`. Node exports createKernel and fetchDistro. The browser export provides createKernel.

CI runs `npm pack --workspace=@wasys-dev/wasys` directly and verifies the file list. The offline consumers install tarballs in fresh directories and check for physical package directories to detect accidental links back into the monorepo.

Use Node 24.20 or newer and a clean checkout of wasys-dev/unkernel at the commit in revisions.json. From the wasys repository root, run

```sh
npm ci --ignore-scripts
node integration/verify-pins.mjs
npm run check:packages -- /path/to/unkernel /path/to/new-output-directory
```

The SDK workflow builds from two checkouts, tests clean offline installations with and without the thin package, and saves the tarballs, file lists, revisions and checksums for seven days. The unkernel PR workflow substitutes its proposed merge and records this actual revision in unkernel.sha. The shared manifest describes the base combination. The FEX pin must match the wafex gitlink.

The manifest pins development sources for compatibility testing. It does not certify the source provenance of separately hosted runtime binaries. No kernel or compiler binary is distributed in the three JS packages. Do not promote PR artifacts directly. Rebuild from reviewed commits, verify the runtime asset and source manifests, run the installed software on real Linux in Node and a browser through shutdown, then verify package ownership, versions and distribution tags separately.

### Linux acceptance

Run the manual **Linux SDK acceptance** workflow on main with a successful
SDK compatibility push run ID. The runner checks the commit, pins, package
checksums and all five runtime asset hashes before booting Alpine. Each
entry point must show the expected shell, ELF, pipe and child exit results,
power down, close the compiler and release every module slot.

* `draft` reads the unpublished runtime assets using an isolated download step with a push-capable
  token that runs no downloaded code. Only this mode substitutes local response bodies for Node downloads.
* `public` exercises public release downloads using the exact candidate tarballs.
* `registry` installs `@wasys-dev/wasys@0.1.0` from npm in a fresh directory and
  checks all three package versions and SHA-512 identities against that build.

Chrome always uses a loopback HTTP mirror with byte ranges, COOP and COEP.
Its two rounds use fresh browser contexts. Node's cold and warm runs share a
per-entry image cache, with a new process and compiler per boot. This tests
image caching, not persistent JIT reuse. The workflow never publishes.
