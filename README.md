# Wasys

[**Open the Linux playground →**](https://playground.wasys.dev/) · [How it works](docs/RUNTIME.md) · [npm](https://www.npmjs.com/package/@wasys-dev/wasys) · [Release and sources](https://github.com/wasys-dev/wasys/releases/tag/v0.1.0)

Wasys runs **x86-64 Alpine Linux 3.21.3** in a browser tab or Node.js. The Linux kernel runs as WebAssembly. The programs on the disk are x86-64 Linux binaries.

Version 0.1.0 builds on [unkernel](https://github.com/pithings/unkernel) and its experimental x86 support. [wafex](https://github.com/wasys-dev/wafex) translates user programs to WebAssembly using the [FEX](https://github.com/FEX-Emu/FEX) decoder and IR. [kwfex](https://github.com/wasys-dev/kwfex) connects this execution engine to Linux memory and system calls.

Try `ps` or `sh -c 'exit 42'; echo $?` in the [playground](https://playground.wasys.dev/). Use a recent desktop Chrome or Edge with JSPI and Memory64. The first boot loads about 42 MiB of runtime files. Commands run locally, guest networking is off and files in `/tmp` disappear on restart. This preview has [known instruction limitations](docs/RUNTIME.md#preview-limits).

## Start in Node.js

Use Node.js 24.20 or newer with WebAssembly JSPI and Memory64. The Linux boot checks use Node.js 25.9.0.

```sh
npm install --save-exact @wasys-dev/wasys@0.1.0
```

Save this as `alpine.mjs` and run `node alpine.mjs`. The first run downloads the disk image and runtime files from the [v0.1.0 release](https://github.com/wasys-dev/wasys/releases/tag/v0.1.0). The example waits for a shell, prints the architecture and shuts down.

```js
import { createKernel, fetchDistro } from "@wasys-dev/wasys/unkernel";

const decoder = new TextDecoder();
let output = "";
const vm = await createKernel({
  distro: await fetchDistro("alpine"),
  memoryMiB: 512,
  net: false,
  vsock: false,
  onOutput(data) {
    const text = typeof data === "string" ? data : decoder.decode(data, { stream: true });
    output += text;
    process.stdout.write(text);
  },
});

try {
  const deadline = Date.now() + 90_000;
  while (!/ALPINE_READY|^\/ # /m.test(output)) {
    if (Date.now() > deadline) throw new Error("Shell did not start");
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await new Promise(resolve => setTimeout(resolve, 350));
  vm.write("uname -m; sync; poweroff -f\n");
  const { code } = await vm.exited;
  if (code !== 0) throw new Error(`Kernel exited with code ${code}`);
} finally {
  await vm.close();
}
```

## Package entry points

| Import | Node.js | Browser |
| --- | --- | --- |
| `@wasys-dev/wasys/unkernel` | `createKernel`, `fetchDistro` | `createKernel` |

The package re-exports these functions from [`@wasys-dev/unkernel@0.3.0-alpha.1`](https://www.npmjs.com/package/@wasys-dev/unkernel/v/0.3.0-alpha.1). That adapter tracks the experimental upstream x86 branch and has its own version. Wasys 0.1.0 has no root JavaScript export or CLI.

If an existing project already imports `wasys/unkernel`, install the scoped package under a **local npm alias** instead.

```sh
npm install --save-exact wasys@npm:@wasys-dev/wasys@0.1.0
```

## Browsers and runtime files

Use a browser-aware bundler and serve the disk image and runtime over HTTP. The browser entry takes a disk URL. The [browser guide](https://github.com/wasys-dev/wasys/blob/v0.1.0/docs/QUICKSTART.md#browser) lists the required files, paths and response headers.

The preview uses one virtual CPU. Test trusted workloads first. Some instructions and devices remain unsupported. See the [release notes and source downloads](https://github.com/wasys-dev/wasys/releases/tag/v0.1.0) for known limitations, checksums and source archives. The SDK is MIT licensed. Linux, Alpine packages and other runtime components retain their own licenses.

## Development

The private root manages two npm workspaces. [packages/wasys](packages/wasys) contains the public entry points and type declarations. [packages/core](packages/core) provides the shared runtime registry. The adapter lives in [wasys-dev/unkernel](https://github.com/wasys-dev/unkernel).

Run `npm ci --ignore-scripts` and `npm pack --workspace=@wasys-dev/wasys --dry-run` to inspect the public package. See the [documentation index](docs/README.md), [package and Linux checks](integration/README.md) and [contributing guide](.github/CONTRIBUTING.md).
