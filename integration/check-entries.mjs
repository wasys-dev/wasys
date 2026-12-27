// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as compat from "wasys/unkernel";
import * as sdk from "@wasys-dev/unkernel";
import * as web from "@wasys-dev/unkernel/web";

const manifest = name => JSON.parse(readFileSync(`node_modules/${name}/package.json`, "utf8"));
const root = manifest("wasys");
assert.deepEqual(Object.keys(compat).sort(), ["createKernel", "fetchDistro"]);
for (const key of Object.keys(compat)) {
  assert.equal(typeof compat[key], "function");
  assert.equal(compat[key], sdk[key]);
}
assert.deepEqual(root.dependencies, {"@wasys-dev/unkernel": "0.3.0-alpha.1"});
assert.deepEqual(manifest("@wasys-dev/unkernel").dependencies, {"@wasys-dev/core": "0.1.0"});
await assert.rejects(import("wasys"), {code: "ERR_PACKAGE_PATH_NOT_EXPORTED"});
const browser = await import(new URL(root.exports["./unkernel"].default.default,
  import.meta.resolve("wasys/package.json")));
assert.equal(typeof browser.createKernel, "function");
assert.equal(browser.createKernel, web.createKernel);
for (const file of ["snapshot-compiler", "snapshot-block", "slot_host", "fastmem-helpers-wasm"]) {
  await import(new URL(`./trackb/${file}.mjs`, import.meta.resolve("@wasys-dev/unkernel")));
}
await assert.rejects(compat.createKernel({
  arch: "x86_64", assets: {offline: true, baseUrl: "https://invalid.example/"},
}), /Offline mode/);
console.log("Installed Node and web exports, host modules and offline rejection verified");
