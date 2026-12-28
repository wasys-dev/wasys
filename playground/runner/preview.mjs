// SPDX-License-Identifier: MIT
// Stage a site-only backport without replacing any immutable release assets.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const source = '827a8f86cdc8e3f239143db28dc6fd3becc45bab';
const digest = 'dc5662060aafbd88b60382086a97fd2177b6d8e287ee82e36cf644cb9828f757';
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
const link = '<a href="https://github.com/wasys-dev/wafex/commit/' + source + '">JIT preview</a>';
for (const page of ['index.html', 'desktop/index.html']) {
  await replace(page, '>v0.1.0<', '>Preview<');
  await replace(page, '>Runtime sources</a>', '>v0.1.0 sources</a> ' + link);
}
await replace('run/index.html', 'v0.1.0 · Experimental', 'v0.1.0 · ' + link);
console.log('Site compiler', source, digest);
