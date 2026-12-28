// SPDX-License-Identifier: MIT
// Use the standalone SDK adapter until it ships in the published runtime.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
const sha = '6498ff3084a8b6d904704e96082aad53d0b95bd3';
for (const [name, hash] of [
  ['linked-memo', 'add7c2064f853b6e46ce1a7cfee6b7b04c2e0548d63652c9bb64128bac106adb'],
  ['same-bytes', '55c021deda9bf924624e512d6d154b38fcb7413cbdfe367e9645e74880ab9327'],
]) {
  const path = 'js/trackb/' + name + '.mjs';
  const bytes = process.env.MEMO_SOURCE
    ? await readFile(process.env.MEMO_SOURCE + '/' + path)
    : Buffer.from(
        await (
          await fetch('https://raw.githubusercontent.com/wasys-dev/unkernel/' + sha + '/' + path)
        ).arrayBuffer(),
      );
  if (createHash('sha256').update(bytes).digest('hex') !== hash) throw Error('Wrong SDK source: ' + path);
  await writeFile('dist/run/' + name + '.mjs', bytes);
}
