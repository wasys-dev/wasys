// SPDX-License-Identifier: MIT
// Pure-MIT Unkernel-compatible subpath (`wasys/unkernel`) for Node.js, defaulting to the `wasys` backend.

export * from "./node.ts";
export { createNodeAssetResolver, defaultAssetCacheDir } from "@wasys-dev/core/node";
