// SPDX-License-Identifier: MIT
// Use the standalone SDK adapter until it ships in the published runtime.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
const sha = '2e2e93fd1b8b2ed6332a3f60cadb540316bdf6fb';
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
  ['linked-memo', 'd719c45f5b964a44e461bd73de1b781048e40cb4d9eb34d1b1ee6dc58246185a'],
  ['same-bytes', 'e363b86013492aa9f56c3cc18519559fd784cf971ccd3748b8fc9266fb188f32'],
]) {
  const path = 'js/trackb/' + name + '.mjs';
  const bytes = process.env.MEMO_SOURCE
    ? await readFile(process.env.MEMO_SOURCE + '/' + path)
    : await download(path, hash);
  if (createHash('sha256').update(bytes).digest('hex') !== hash) throw Error('Wrong SDK source: ' + path);
  await writeFile('dist/run/' + name + '.mjs', bytes);
}
