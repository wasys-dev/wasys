// SPDX-License-Identifier: MIT
// Wire opt-in runtime policies to a disposable copy of the frozen experiment.
// No change to the installed SDK, WebAssembly modules, or published packages.
import { copyFile, readFile, writeFile } from 'node:fs/promises';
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
  await copyFile('runner/pc-modules.mjs',dir+'pc-modules.mjs');
  await replace('slot_host.mjs','export function createSlotHost(',
    "import {pcModules} from './pc-modules.mjs';\nexport function createSlotHost(");
  await replace('slot_host.mjs','  const instantiateBlock =',`
  const pcCache=(globalThis.templateMode & 8)?pcModules():null;
  if (pcCache) {
    if (!fastInstantiate || typeof createMemoryBlockInstantiator!=='function')
      throw Error('Missing entry-binding instantiator');
    globalThis.readPcModules=pcCache.stats;
  }
  const instantiateBlock =`);
  await replace('slot_host.mjs','const compiled = new WebAssembly.Module(bytes);',
    'const {compiled,base}=pcCache?pcCache.compile(bytes):{compiled:new WebAssembly.Module(bytes)};');
  await replace('slot_host.mjs','const instance = instantiateBlock(compiled);',
    'const instance = instantiateBlock(compiled,base);');
  await replace('slot_host.mjs','assertShutdown: () => {',
    'assertShutdown: () => { pcCache?.close();');
  await replace('snapshot-block.mjs','return (compiled) => new WebAssembly.Instance(compiled, importObject);',`
  return (compiled,base) => {
    if (base===undefined) return new WebAssembly.Instance(compiled,importObject);
    env.wafex_entry_pc=base;
    try { return new WebAssembly.Instance(compiled,importObject); }
    finally { env.wafex_entry_pc=undefined; }
  };`);
}
