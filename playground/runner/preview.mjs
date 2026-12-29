// SPDX-License-Identifier: MIT
// Stage a site-only backport without replacing any immutable release assets.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const source = process.env.PREVIEW_SOURCE ?? '54a716cadc34a7fb96494528bc27d3cdd968eff4';
const digest = process.env.PREVIEW_DIGEST ?? '2054b6b1c4b112bdf3b2b7575f4ef732d5fbda28e0420eac71fc9b4333ff6ea6';
const path = 'preview/' + digest + '.wasm';
const bytes = await readFile(process.argv[2]);
if (createHash('sha256').update(bytes).digest('hex') !== digest) throw Error('Unknown compiler build');
await mkdir('dist/preview', { recursive: true });
await writeFile('dist/' + path, bytes);

async function replace(file, before, after) {
  const text = await readFile('dist/' + file, 'utf8');
  if (text.split(before).length !== 2) throw Error('Unexpected input: ' + file);
  await writeFile('dist/' + file, text.replace(before, after));
}
const adapter = 'modules/@wasys-dev/unkernel/dist/core/wasys-backend.js';
await replace(adapter, 'x86_64/wafex/compiler.wasm', '../' + path);
await replace(adapter, '09ae9acda3fec91e190d33751b8595dc8f7b4f05e0eeec035a3ffea75c559d45', digest);
if (['all1', 'notail64', 'all2_notail', 'seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace'].includes(process.env.C3_DIAG_ARM)) {
  await replace(
    'modules/@wasys-dev/unkernel/dist/trackb/snapshot-compiler.mjs',
    'tailChaining: true, mem32Table32: true',
    'tailChaining: false, mem32Table32: true',
  );
  console.log('Diagnostic adapter tailChaining=false for ' + process.env.C3_DIAG_ARM);
}
const link = '<a href="https://github.com/wasys-dev/wafex/commit/' + source + '">JIT preview</a>';
for (const page of ['index.html', 'desktop/index.html']) {
  await replace(page, '>v0.1.0<', '>Preview<');
  await replace(page, '>Runtime sources</a>', '>v0.1.0 sources</a> ' + link);
}
await replace('run/index.html', 'v0.1.0 · Experimental', 'v0.1.0 · ' + link);
console.log('Site compiler', source, digest);
