// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_ASSET_MANIFEST } from "../src/assets.ts";

test("Node finds the separately exported kernel asset", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wasys-asset-probe-"));
  try {
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
    await fs.cp(src, path.join(dir, "src"), { recursive: true });
    await fs.writeFile(path.join(dir, "package.json"), '{"type":"module"}');
    const pkg = path.join(dir, "node_modules/@wasys-dev/kernel-assets");
    await fs.mkdir(path.join(pkg, "dist"), { recursive: true });
    await fs.writeFile(path.join(pkg, "package.json"), JSON.stringify({
      name: "@wasys-dev/kernel-assets", type: "module",
      exports: { "./dist/*": "./dist/*" },
    }));
    await fs.writeFile(path.join(pkg, "dist/vmlinux.wasm"), new Uint8Array([0, 97, 115, 109]));
    const { probeNodeOptionalAssetPackage } = await import(pathToFileURL(path.join(dir, "src/node.ts")).href);
    const descriptor = DEFAULT_ASSET_MANIFEST["wasys-kernel"];
    const found = await probeNodeOptionalAssetPackage(descriptor);
    assert.ok(found);
    assert.equal(fileURLToPath(found), path.join(pkg, "dist/vmlinux.wasm"));
    assert.equal(await probeNodeOptionalAssetPackage({ ...descriptor, packageName: "@example/custom" }), undefined);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
