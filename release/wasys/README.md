# Wasys

Use the compatibility entry point in Node.js.

```js
import { createKernel, fetchDistro } from "wasys/unkernel";
```

The browser entry exports createKernel. The implementation is provided by the pinned @wasys-dev/unkernel package. Runtime assets are distributed separately.

The paired Wasys v0.1.0 release hosts the x86_64 runtime assets and distro index. For self-hosted installations set WASYS_ASSET_BASE_URL for the runtime mirror and UNKERNEL_RELEASE_URL for the distro mirror. Browser clients need a CORS-enabled asset endpoint.
