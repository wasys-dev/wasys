# Wasys 0.1.0 quick start

## Node.js

Install `@wasys-dev/wasys@0.1.0` and run the [Node.js example](../README.md#start-in-nodejs). The first boot needs network access. The default x86-64 runtime and Alpine disk are published alongside the [release](https://github.com/wasys-dev/wasys/releases/tag/v0.1.0).

The Node entry includes `fetchDistro`. The browser entry expects a disk URL. Both provide `createKernel`. Always close the VM with `await vm.close()` when finished, including after a failed command.

## Browser

Install the same npm package. Use a bundler that selects the browser entry and a browser with JSPI, Memory64 and shared WebAssembly memory. Serve the page over HTTPS or localhost with these headers.

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Download the following files from the [release](https://github.com/wasys-dev/wasys/releases/tag/v0.1.0), verify them against `SHA256SUMS` and serve them at these paths.

| File | URL path |
| --- | --- |
| `kernel32.wasm` | `/assets/x86_64/hybrid/kernel32.wasm` |
| `compiler.wasm` | `/assets/x86_64/wafex/compiler.wasm` |
| `initramfs-alpine-rc.cpio` | `/assets/x86_64/initramfs-alpine-rc.cpio` |
| `alpine.ext4` | `/assets/alpine.ext4` |

Enable HTTP byte ranges for the disk. If assets come from another origin, configure CORS as well.

```js
import { createKernel } from "@wasys-dev/wasys/unkernel";

const vm = await createKernel({
  distro: new URL("/assets/alpine.ext4", location.href).href,
  assets: { baseUrl: new URL("/assets/", location.href).href },
  memoryMiB: 512,
  net: false,
  vsock: false,
  onOutput: data => console.log(data),
});
```

After the shell starts, use `vm.write("uname -m; sync; poweroff -f\n")` and wait for `vm.exited`. See the [shared Node and Chrome test](../integration/acceptance/boot.mjs) for prompt detection, timeouts and cleanup.
