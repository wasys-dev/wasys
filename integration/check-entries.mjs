// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { lstatSync, readFileSync } from "node:fs";
import * as compat from "@wasys-dev/wasys/unkernel";
import * as sdk from "@wasys-dev/unkernel";
import * as web from "@wasys-dev/unkernel/web";

const manifest = name => JSON.parse(readFileSync(`node_modules/${name}/package.json`, "utf8"));
const root = manifest("@wasys-dev/wasys");
assert.equal(root.repository.directory, "packages/wasys");
for (const name of ["wasys", "unkernel", "core"]) {
  assert.ok(lstatSync("node_modules/@wasys-dev/" + name).isDirectory());
}
assert.equal(root.name, "@wasys-dev/wasys");
assert.equal(root.version, "0.1.0");
assert.equal(root.publishConfig.access, "public");
assert.equal(root.publishConfig.registry, "https://registry.npmjs.org/");
assert.deepEqual(Object.keys(compat).sort(), ["createKernel", "fetchDistro"]);
for (const key of Object.keys(compat)) {
  assert.equal(typeof compat[key], "function");
  assert.equal(compat[key], sdk[key]);
}
assert.deepEqual(root.dependencies, {"@wasys-dev/unkernel": "0.3.0-alpha.1"});
assert.deepEqual(manifest("@wasys-dev/unkernel").dependencies, {"@wasys-dev/core": "0.1.0"});
await assert.rejects(import("@wasys-dev/wasys"), {code: "ERR_PACKAGE_PATH_NOT_EXPORTED"});
const browser = await import(new URL(root.exports["./unkernel"].default.default,
  import.meta.resolve("@wasys-dev/wasys/package.json")));
assert.deepEqual(Object.keys(browser), ["createKernel"]);
assert.equal(typeof browser.createKernel, "function");
assert.equal(browser.createKernel, web.createKernel);
for (const file of ["snapshot-compiler", "snapshot-block", "slot_host", "fastmem-helpers-wasm"]) {
  await import(new URL(`./trackb/${file}.mjs`, import.meta.resolve("@wasys-dev/unkernel")));
}
await assert.rejects(compat.createKernel({
  arch: "x86_64", assets: {offline: true, baseUrl: "https://invalid.example/"},
}), /Offline mode/);
console.log("Installed Node and web exports, host modules and offline rejection verified");

// Run through the installed consumer without contacting a staged release.
const requested = [];
await assert.rejects(compat.createKernel({
  assets: {fetch: async url => {
    requested.push(String(url));
    return new Response(null, {status: 404});
  }},
}), {code: "download"});
const systemBase = "https://github.com/wasys-dev/wasys/releases/download/v0.1.0/";
assert.deepEqual(requested.sort(),
  ["compiler.wasm", "initramfs-alpine-rc.cpio", "kernel32.wasm"].map(file => systemBase + file));
const realFetch = globalThis.fetch;
try {
  const urls = [];
  globalThis.fetch = async url => {
    urls.push(String(url));
    return Response.json({distros: []});
  };
  await assert.rejects(compat.fetchDistro("alpine", {cacheDir: "./empty-index"}), /no distro/);
  assert.deepEqual(urls, [systemBase + "distros.json"]);
} finally {
  globalThis.fetch = realFetch;
}
console.log("Verified matching system and distro release URLs");
