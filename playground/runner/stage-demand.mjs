// SPDX-License-Identifier: MIT
// Wire opt-in runtime policies to a disposable copy of the frozen experiment.
// No change to the installed SDK, WebAssembly modules, or published packages.
import { readFile, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
for (const arm of ['off', 'session']) {
  const dir = 'dist/' + arm + '/@wasys-dev/unkernel/dist/trackb/';
  async function replace(file, before, after) {
    const src = await readFile(dir + file, 'utf8');
    assert.equal(src.split(before).length, 2, before);
    await writeFile(dir + file, src.replace(before, after));
  }
  await replace('snapshot-compiler.mjs', 'traceBranches && limit > 1);',
    'traceBranches && limit > 1 && (globalThis.branchPolicy?.allow(pc) ?? true));');
  await replace('execution.mjs', 'return bridge.compileSnapshot(...args);',
    'return globalThis.restaging ? globalThis.restaging.compileSnapshot(...args) : bridge.compileSnapshot(...args);');
  await replace('execution.mjs', 'let configured = false;',
    'globalThis.restaging = hybrid && globalThis.makePolicy?.(bridge, backend.compile_snapshot); let configured = false;');
}
