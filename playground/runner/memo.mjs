// SPDX-License-Identifier: MIT
// The translation cache belongs to wafex. The Linux SDK provides the imports.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
const sha = '00eb85eb11d67c613124af72aec41d25cb64a00c';
for (const [name, hash] of [
  ['linked-memo', 'd3f45fddc3765cd09a12bf3d10e4eeebea3eb1d89db45f18d85ca540ffcd5ec1'],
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
