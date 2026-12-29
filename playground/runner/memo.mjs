// SPDX-License-Identifier: MIT
// The translation cache belongs to wafex. The Linux SDK provides the imports.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
const sha = 'f3835fad5d52560b25beb611fd4f17b04ee1e3d0';
for (const [name, hash] of [
  ['linked-memo', '86226226d138010ac3ffa7ba04b4d3c3499c23e5dfd6dfaeaa6cb1cad24186ed'],
  ['same-bytes', 'a7f6520551611198f447e8741cdbe1ca623ae70b9978559ae022e6fa8b7e245a'],
]) {
  const path = 'runtime/' + name + '.mjs';
  const bytes = process.env.MEMO_SOURCE
    ? await readFile(process.env.MEMO_SOURCE + '/' + path)
    : Buffer.from(
        await (
          await fetch('https://raw.githubusercontent.com/wasys-dev/wafex/' + sha + '/' + path)
        ).arrayBuffer(),
      );
  if (createHash('sha256').update(bytes).digest('hex') !== hash) throw Error('Wrong wafex source: ' + path);
  await writeFile('dist/run/' + name + '.mjs', bytes);
}
