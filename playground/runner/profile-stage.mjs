// SPDX-License-Identifier: MIT
// Instrument only disposable CI output. Keep the compiler bytes and Linux untouched.
import { readFile, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
for (const arm of ['off', 'session']) {
  const dir = 'dist/' + arm + '/@wasys-dev/unkernel/dist/trackb/';
  async function replace(file, before, after) {
    const src = await readFile(dir + file, 'utf8');
    assert.equal(src.split(before).length, 2, before);
    await writeFile(dir + file, src.replace(before, after));
  }
  await replace('snapshot-compiler.mjs', 'pilot:{', 'pilot:{stage:globalThis.compilerStage,');
  await replace('snapshot-compiler.mjs', 'traceBranches && limit > 1);',
    'traceBranches && limit > 1 && (globalThis.branchPolicy?.allow(pc) ?? true));');
  await replace('execution.mjs', 'return bridge.compileSnapshot(...args);',
    'return globalThis.chooseDraft(args, bridge, backend.compile_snapshot);');
  await replace('snapshot-compiler.mjs', 'if (result.block.length > offset(capacity)) return 0;', `
    if (result.block.length > offset(capacity)) return 0;
    if (globalThis.observeSpan && !compiler.getUsedBranchPage() && !compiler.getBranchPageSpan().length) {
      const n = compiler.getLastDecodedBytes();
      if (n && n <= bytes.length && n <= 4096 - Number(pc & 4095n)) globalThis.observeSpan(pc, bytes.subarray(0,n));
    }`);
  async function measure(file, pairs) {
    let src = await readFile(dir + file, 'utf8');
    for (const [start, end, name] of pairs) {
      assert.equal(src.split(start).length, 2, start);
      assert.equal(src.split(end).length, 2, end);
      src = src.replace(start, 'const t_' + name + ' = performance.now();\n' + start)
        .replace(end, 'globalThis.cpuTrace.' + name + ' += performance.now() - t_' + name + ';\n' + end);
    }
    await writeFile(dir + file, src);
  }
  await measure('snapshot-compiler.mjs', [
    ['const status=coldTrial ?', 'if (status===0 || status===4', 'compilerMs'],
    ['const block=hasMemory ?', 'return {block,telemetry:result.telemetry', 'adaptMs'],
  ]);
  await measure('slot_host.mjs', [
    ['const compiled = new WebAssembly.Module(bytes);', '// General profile: enforce', 'moduleMs'],
    ['const instance = instantiateBlock(compiled);', 'const run = instance.exports.run;', 'instanceMs'],
  ]);
  await replace('snapshot-compiler.mjs','if (status===5) {',
    'if (status===5) { globalThis.cpuTrace.branchDiscardMs += performance.now() - t_compilerMs;');
}
