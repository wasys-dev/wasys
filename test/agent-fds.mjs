// SPDX-License-Identifier: MIT
// Run with WASYS_FD_INITCPIO, WASYS_FD_RUNTIME and optionally WASYS_FD_PROBE.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const { WASYS_FD_INITCPIO, WASYS_FD_RUNTIME, WASYS_FD_PROBE = "/bin/agent-fds" } = process.env;
if (!WASYS_FD_INITCPIO || !WASYS_FD_RUNTIME) throw Error("Set WASYS_FD_INITCPIO and WASYS_FD_RUNTIME");
const { createKernel } = await import("../src/node.ts");
const runtime = await import(pathToFileURL(resolve(WASYS_FD_RUNTIME)).href);
const vm = await createKernel({ runtime, cpus: 1, initcpio: new Uint8Array(await readFile(WASYS_FD_INITCPIO)) });
async function ptyProbe() {
  const proc = await vm.spawn(WASYS_FD_PROBE, []);
  let output = "";
  const off = proc.onData(data => { output += new TextDecoder().decode(data); });
  try {
    assert.equal(await proc.exited, 0, output);
    assert.match(output, /FD_OK/, output);
    assert.doesNotMatch(output, /FD_LEAK/, output);
  } finally { off(); }
}
async function execProbe() {
  const result = await vm.exec(WASYS_FD_PROBE, []);
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.match(result.stdout, /FD_OK/, result.stdout);
  assert.doesNotMatch(result.stdout, /FD_LEAK/, result.stdout);
}
try {
  for (let round = 0; round < 3; round++) {
    await Promise.all([...Array.from({ length: 3 }, ptyProbe), ...Array.from({ length: 5 }, execProbe)]);
  }
  console.log("agent-fds: 3 rounds of concurrent PTY and exec passed");
} finally { await vm.stop(); }
