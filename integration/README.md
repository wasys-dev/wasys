# Testing the SDK candidate

The root package is the private development workspace. The public 0.1.0 entry point lives in release/wasys. Its only API subpath is wasys/unkernel. Node exports createKernel and fetchDistro. The browser export provides createKernel.

Use Node 24.20 or newer and a clean checkout of wasys-dev/unkernel at the commit in revisions.json. From the wasys repository root, run

```sh
npm ci --ignore-scripts
node integration/verify-pins.mjs
npm run check:packages -- /path/to/unkernel /path/to/new-output-directory
```

The SDK workflow builds from two checkouts, tests clean offline installations with and without the thin package, and saves the tarballs, file lists, revisions and checksums for seven days. The unkernel PR workflow substitutes its proposed merge and records this actual revision in unkernel.sha. The shared manifest describes the base combination. The FEX pin must match the wafex gitlink.

The manifest pins development sources for compatibility testing. It does not certify the source provenance of separately hosted runtime binaries. No kernel or compiler binary is distributed in the three JS packages. Do not promote PR artifacts directly. Rebuild from reviewed commits, verify the runtime asset and source manifests, run the installed software on real Linux in Node and a browser through shutdown, then verify package ownership, versions and distribution tags separately.
