# Wasys Playground

[Open the terminal](https://playground.wasys.dev/) in a recent desktop Chrome or Edge. This site is a separate consumer of the published `@wasys-dev/wasys@0.1.0` browser entry. It is not included in the npm SDK.

## Run locally

From this directory with Node 25.9.0 and Google Chrome installed, run

```sh
npm ci --ignore-scripts
npm run build
node server.mjs
```

Visit http://127.0.0.1:4173/. The build verifies all four release files against [the pinned hashes](../integration/runtime.sha256). Set `WASYS_RUNTIME` to a directory containing those downloads to build offline after installing dependencies. Keep the isolation headers in [public/_headers](public/_headers) when serving the files elsewhere.

The page uses xterm.js and its FitAddon. A dedicated module worker runs the published SDK with networking and vsock disabled. The page loads the 24 MiB disk into a verified Blob so the SDK can read byte ranges locally. The shell mounts procfs and a 64 MiB tmpfs. Restart discards the worker and all changes. Use Power off to shut down gracefully before restarting.

## Test and deploy

Run `npm test` after building. The test launches Chrome and checks the serial output, controls, fresh temporary storage, exit status, JIT slot balance and compiler shutdown across two boots. The second boot uses a narrow viewport on desktop Chrome. Set `PLAYGROUND_URL=https://playground.wasys.dev/` to check the hosted site. No Cloudflare credentials are needed for PR checks.

Maintainers can deploy the verified `dist/` as static assets with `wrangler deploy` from this directory. [wrangler.jsonc](wrangler.jsonc) targets only the playground hostname. Deployment is independent of the npm and kernel releases.
