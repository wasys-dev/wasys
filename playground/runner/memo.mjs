// SPDX-License-Identifier: MIT
// Use the standalone SDK adapter until it ships in the published runtime.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
const sha = 'ed37ea84078866e84ff34a4268d93c7846756754';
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
  ['linked-memo', 'e9db31e4db03de984d82d77ebe3e3dbeb404f784b7860a642a6fb2ae888036de'],
  ['same-bytes', '55c021deda9bf924624e512d6d154b38fcb7413cbdfe367e9645e74880ab9327'],
]) {
  const path = 'js/trackb/' + name + '.mjs';
  const bytes = process.env.MEMO_SOURCE
    ? await readFile(process.env.MEMO_SOURCE + '/' + path)
    : await download(path, hash);
  if (createHash('sha256').update(bytes).digest('hex') !== hash) throw Error('Wrong SDK source: ' + path);
  await writeFile('dist/run/' + name + '.mjs', bytes);
}
