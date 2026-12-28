// SPDX-License-Identifier: MIT
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile, appendFile } from 'node:fs/promises';

const uri = 'https://registry.npmjs.org/@unoci/cli/-/cli-0.1.1.tgz';
const tar = process.env.UNOCI_TARBALL
  ? await readFile(process.env.UNOCI_TARBALL)
  : Buffer.from(await (await fetch(uri)).arrayBuffer());
if (
  createHash('sha256').update(tar).digest('hex') !==
  'edd37138e0e7bfeb2a719856859fd075ab7a3f2e4cb79577d1dc479b364a2e1d'
)
  throw Error('Unexpected @unoci/cli archive');
const encoder = execFileSync('tar', ['-xzO', 'package/wasm/unoci.wasm'], {
  input: tar,
  maxBuffer: 4 * 1024 * 1024,
});
await writeFile('dist/run/unoci.wasm', encoder);
const license = await readFile('../LICENSE', 'utf8');
await appendFile(
  'dist/licenses.txt',
  '\n\nunoci.wasm from @unoci/cli 0.1.1 (https://github.com/taeold/unoci)\nMIT License\nCopyright (c) unoci contributors\n' +
    license.slice(license.indexOf('Permission is hereby')),
);
execFileSync(process.env.X86_64_CC || 'cc', [
  '-Os',
  '-Wall',
  '-Wextra',
  '-Werror',
  '-nostdlib',
  '-static',
  '-no-pie',
  '-fno-stack-protector',
  '-fno-builtin',
  '-s',
  '-o',
  'dist/run/init.bin',
  'runner/init.c',
]);
await import('./memo.mjs');
