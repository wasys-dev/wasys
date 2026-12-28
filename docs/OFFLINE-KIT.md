# Run the offline candidate

> Historical workspace documentation. For the published 0.1.0 package, see the [current quick start](QUICKSTART.md).

Use the complete evaluation kit from the maintainer. The kit contains seven npm archives, a checksum list, examples, source materials and a local server. These instructions use the archives directly and require no npm registry. The directory label identifies the candidate. The package versions inside are staged for the intended release.

Use Linux with Bash, GNU coreutils, npm and a Node.js build with WebAssembly memory64 and JSPI. The tested versions were Node.js 25.9.0 and Chrome 153.0.8010.36. Use trusted guest programs and an isolated test directory.

## Node.js

From the extracted kit, choose a directory that does not exist. Verify the outer archive against a trusted digest before running any script.

```sh
sha256sum --quiet -c SHA256SUMS
bash install.sh ../wasys-demo
cd ../wasys-demo
node hello.mjs x86_64
node hello.mjs arm64
node check.mjs arm64
./node_modules/.bin/wasys --offline --arch arm64 -- uname -m
```

The first two runs print `x86_64` or `aarch64`, followed by `HELLO` and a clean stop. The longer check exercises exit codes, pipes and a filesystem sync. The CLI example prints `aarch64`. For a separate guest shutdown test run `node poweroff.mjs x86_64` or `node poweroff.mjs arm64`. The guest may close the command channel during shutdown. The expected final result on this kernel is `halt` with code zero. A host-initiated `vm.stop()` reports `stopped`.

## Chrome

From the kit directory, run the following command and open the printed loopback URL in Chrome.

```sh
node serve-installed.mjs ../wasys-demo 8080
```

Choose an architecture, start the VM and run Echo and Uname. Stop it before changing architectures. Close the tab and use Ctrl+C to end the server. The server maps the installed JavaScript modules for both the page and module workers. It sends cross-origin isolation headers. Opening a local HTML file directly will not reproduce that setup.

## Self-hosted assets

The local packages supply the base images and kernel for the examples. To use an HTTP mirror, supply the expected digest independently of the mirror. This candidate does not have a default trusted hash for a custom kernel URL. In testing an unpinned resolver accepted altered bytes. The following asset options apply only to the kernel shipped in this kit.

```js
const assets = {
  baseUrl: "https://your-mirror.example/",
  manifest: {
    "wasys-kernel": {
      sha256: "3b6d422e2aa917d2283855ab4132d532773d1d31d22004650078700d326d2f02"
    }
  }
};
```

Pass `assets` to `createKernel` and serve `vmlinux.wasm` at the base URL. Offline mode rejects HTTP, including loopback mirrors. Update the trusted hash whenever the image changes.
