// SPDX-License-Identifier: MIT
// Instrument only disposable CI output. Keep the compiler bytes and Linux untouched.
import { readFile, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
for (const arm of ['off', 'session']) {
  const dir = 'dist/' + arm + '/@wasys-dev/unkernel/dist/trackb/';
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
}
