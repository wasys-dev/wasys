// SPDX-License-Identifier: MIT
// Use the standalone SDK adapter until it ships in the published runtime.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
const sha = '6498ff3084a8b6d904704e96082aad53d0b95bd3';
async function download(path, hash) {
  const sources = [
    'https://raw.githubusercontent.com/wasys-dev/unkernel/' + sha + '/' + path,
    'https://api.github.com/repos/wasys-dev/unkernel/contents/' + path + '?ref=' + sha,
  ];
  for (const url of sources) {
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/vnd.github.raw+json' },
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) throw Error('HTTP ' + res.status);
      const bytes = Buffer.from(await res.arrayBuffer());
      if (createHash('sha256').update(bytes).digest('hex') !== hash)
        throw Error('Unexpected digest for ' + bytes.length + ' bytes');
      return bytes;
    } catch (e) {
      console.warn(new URL(url).host, path, e.message);
    }
  }
  throw Error('Cannot download verified SDK source: ' + path);
}
for (const [name, hash] of [
  ['linked-memo', 'add7c2064f853b6e46ce1a7cfee6b7b04c2e0548d63652c9bb64128bac106adb'],
  ['same-bytes', '55c021deda9bf924624e512d6d154b38fcb7413cbdfe367e9645e74880ab9327'],
]) {
  const path = 'js/trackb/' + name + '.mjs';
  const bytes = process.env.MEMO_SOURCE
    ? await readFile(process.env.MEMO_SOURCE + '/' + path)
    : await download(path, hash);
  if (createHash('sha256').update(bytes).digest('hex') !== hash) throw Error('Wrong SDK source: ' + path);
  await writeFile('dist/run/' + name + '.mjs', bytes);
}
