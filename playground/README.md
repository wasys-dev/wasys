# Wasys Playground

[Open the terminal](https://playground.wasys.dev/) in a recent desktop Chrome or Edge. This site is a separate consumer of the published `@wasys-dev/wasys@0.1.0` browser entry. It is not included in the npm SDK.

## Run a Docker Hub image

In the [image runner](https://playground.wasys.dev/run/) enter a public image such as
`hello-world`, `alpine:3.21` or `python:3.12-alpine`. Select **Run image**.
Alpine runs interactively without shell job control. Type `uname -m` and then `exit`. For Python, try **Override CMD**
with `["python","-c","print(6*7)"]`. The override replaces CMD and keeps ENTRYPOINT.
The launcher passes argument strings directly to execve without shell interpolation.

Use trusted linux/amd64 CLI images. The app runs as root in a browser-hosted Linux
instance with 512 MiB RAM, a read-only root and writable temporary /tmp.
Processes inside one VM can communicate on localhost. No ports are published.
Images that rely on non-root users, writable installs, external volumes,
GUI forwarding or external networking are outside this runner's scope. The [app lab](https://playground.wasys.dev/desktop/)
has separate X11 and Blender experiments. No Docker daemon is required.

### What is cached

* The Worker relays public Docker Hub lookups to fixed registry hosts, with the
  Google public mirror as a fallback. The image name goes to the relay.
  Tags have a short cache lifetime. A manifest digest selects immutable content.
* A dedicated browser worker selects linux/amd64 and verifies the config and layer
  sizes and SHA-256 digests. It feeds the ordered tar streams, including OCI whiteouts,
  to the [unoci](https://github.com/taeold/unoci) EROFS encoder from MIT-licensed
  `@unoci/cli@0.1.1`. Only the pinned Wasm encoder ships, without the CLI.
* The first conversion downloads all layers. Limits are 40 tar or gzip layers,
  128 MiB compressed total and 512 MiB unpacked. The browser
  writes EROFS parts directly to origin-private storage and marks the disk ready
  only after conversion and flush. A retry overwrites an interrupted conversion.
* Subsequent starts resolve the image version and reuse the disk by manifest digest.
  Linux requests byte ranges from that file. Bytes read counts repeated reads too.
  **Clear image cache** deletes the converted disks on this origin. Browser HTTP
  caching of immutable assets is separate. **Stop** terminates the worker immediately.
  For clean shutdown exit the image command.
* Within a single Linux boot the runner also reuses compiled x86 blocks at the
  same program counter after checking the current code bytes and compilation
  context. This cache holds up to 32 MiB of payload and is discarded on shutdown.
  The build verifies the two adapter files from the
  [pinned SDK source](https://github.com/wasys-dev/unkernel/tree/6498ff3084a8b6d904704e96082aad53d0b95bd3/js/trackb).
  The default build uses the published 0.1.0 compiler and kernel.

To check a large layer, run `postgres:17-alpine` with **Override CMD**
set to `["postgres","--version"]`. This checks the executable without
initializing a database.

To try local TCP, run `redis:8.0-alpine` with **Override CMD** set to
`["/bin/sh","-l"]`. Run `redis-server --daemonize yes`, then `redis-cli ping`
once the daemon is ready. Expect `PONG`. Run `redis-cli shutdown nosave`
and then `exit`. This only connects processes inside this VM.

### Playground compiler preview

The hosted site uses the 0.1.0 kernel and a
[wafex backport](https://github.com/wasys-dev/wafex/commit/827a8f86cdc8e3f239143db28dc6fd3becc45bab)
that keeps linked calls within the remaining instruction budget and preserves
register writes when combining arithmetic instructions. It keeps
the original FEX revision. After a normal build, run
`node runner/preview.mjs /path/to/compiler.wasm` to stage the same preview.
The script checks the compiler digest and updates only generated files.
The compiler is available at the content-addressed path in
`runner/preview.sha256` under https://playground.wasys.dev/ and in the
[original build](https://github.com/wasys-dev/wafex/actions/runs/52309472892).
The npm packages and the immutable release downloads remain unchanged.

To exercise Node.js, run `node:26-alpine` with **Override CMD** set to
`["/bin/sh","-l"]`. Run `node -e 'console.log(6*7)'` and expect `42`.
Starting a fresh process can take about a minute. Ruby 4.0 on Alpine can
still abort at startup. A successful version check alone does not establish
that an interpreter can run scripts.

## Run locally

From this directory on Linux x86-64 with a C compiler, tar, Node 25.9.0 and Google Chrome installed, run

```sh
npm ci --ignore-scripts
npm run build
node server.mjs
```

Visit http://127.0.0.1:4173/. The build verifies all four release files against [the pinned hashes](../integration/runtime.sha256). To build offline after installing dependencies, set `WASYS_RUNTIME` to the release downloads and `UNOCI_TARBALL` to the pinned npm archive. Use `X86_64_CC` to choose an x86-64 Linux cross-compiler. For the registry endpoint use `npx wrangler dev` after building. The static server alone serves the terminal and app lab. Keep the isolation headers in [public/_headers](public/_headers) when serving the files elsewhere.

The page uses xterm.js and its FitAddon. A dedicated module worker runs the published SDK with networking and vsock disabled. The page loads the 24 MiB disk into a verified Blob so the SDK can read byte ranges locally. The shell mounts procfs and a 64 MiB tmpfs. Restart discards the worker and all changes. Use Power off to shut down gracefully before restarting.

## Test and deploy

Run `npm test` after building. The test launches Chrome and checks the serial output, controls, fresh temporary storage, exit status, JIT slot balance and compiler shutdown across two boots. The second boot uses a narrow viewport on desktop Chrome. Set `PLAYGROUND_URL=https://playground.wasys.dev/` to check the hosted site. No Cloudflare credentials are needed for PR checks.

Run `node runner/browser.mjs` for the Docker Hub checks. The local Chrome test uses the hosted registry relay. Set `PLAYGROUND_URL=https://playground.wasys.dev` to exercise the entire hosted service. The test checks a shell-free image, two Alpine boots, local disk reuse and a multilayer Python image.

Maintainers can deploy the verified `dist/` and the registry Worker with `wrangler deploy` from this directory. [wrangler.jsonc](wrangler.jsonc) targets only the playground hostname. Deployment is independent of the npm and kernel releases.
