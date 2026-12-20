// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_ASSET_MANIFEST } from "../packages/core/src/assets.ts";

const pack = fileURLToPath(new URL("../scripts/pack-release.mjs", import.meta.url));
test("release packaging requires the pinned kernel or an explicit trusted digest", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wasys-digest-test-"));
  try {
    const wasm = path.join(dir, "kernel.wasm");
    const bytes = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
    await fs.writeFile(wasm, bytes);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const args = ["--out", path.join(dir, "out"), "--kernel-wasm", wasm,
      "--kernel-runtime", path.join(dir, "missing-runtime"),
      "--linux-source-url", "https://example.test/linux",
      "--linux-revision", "3bd582f3114a8c52766f471842da463a42a19028",
      "--linux-license", wasm];
    const run = extra => spawnSync(process.execPath, [pack, ...args, ...extra], { encoding: "utf8" });
    const source = await fs.readFile(pack, "utf8");
    assert.ok(source.includes('const defaultKernelSha256 = "' + DEFAULT_ASSET_MANIFEST["wasys-kernel"].sha256 + '"'));
    assert.match(run([]).stderr, /Kernel SHA256 does not match/);
    assert.match(run(["--linux-revision", "a".repeat(40)]).stderr, /Alternate Linux revisions require/);
    assert.match(run(["--kernel-sha256", "invalid"]).stderr, /trusted SHA256/);
    assert.match(run(["--kernel-sha256", "0".repeat(64)]).stderr, /Kernel SHA256 does not match/);
    // Matching custom digest gets past validation, then fails before compilation.
    assert.match(run(["--kernel-sha256", sha]).stderr, /code-arena-build\.json/);
    assert.equal(await fs.stat(path.join(dir, "out")).catch(() => undefined), undefined);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
