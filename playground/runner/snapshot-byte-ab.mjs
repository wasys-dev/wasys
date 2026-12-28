// SPDX-License-Identifier: MIT
import {chromium} from 'playwright-core';
import {readFile} from 'node:fs/promises';
import {strict as assert} from 'node:assert';

const browser = await chromium.launch({channel:'chrome'});
try {
  const page = await browser.newPage();
  const files = new Map(await Promise.all(['baseline','candidate'].map(async name =>
    ['/' + name + '.mjs', await readFile(name + '.mjs', 'utf8')])));
  await page.route('http://localhost/**', route => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({headers:{
      'Cross-Origin-Opener-Policy':'same-origin',
      'Cross-Origin-Embedder-Policy':'require-corp',
    }, contentType:path === '/' ? 'text/html' : 'text/javascript',
    body:path === '/' ? '<title>Snapshot comparison</title>' : files.get(path) ?? ''});
  });
  await page.goto('http://localhost/');
  const rows = await page.evaluate(async () => {
    const a = (await import('/baseline.mjs')).sameBytes;
    const b = (await import('/candidate.mjs')).sameBytes;
    const results = [];
    if (!crossOriginIsolated || typeof process !== 'undefined') throw Error('expected browser path');
    const median = times => times.sort((x,y) => x-y)[times.length >> 1];
    for (const n of [128, 513, 960, 4096]) {
      const input = new Uint8Array(new SharedArrayBuffer(n + 11), 3, n);
      const saved = new Uint8Array(new ArrayBuffer(n + 11), 5, n);
      for (let i = 0; i < n; ++i) input[i] = i * 31 + (i >>> 8);
      saved.set(input);
      if (!a(input,saved) || !b(input,saved)) throw Error('unchanged input rejected');
      for (let i = 0; i < n; ++i) {
        input[i] ^= 1;
        if (a(input,saved) || b(input,saved)) throw Error('stale byte at ' + i);
        input[i] ^= 1;
      }
      const measure = compare => {
        const count = 40000;
        const start = performance.now();
        let hits = 0;
        for (let j = 0; j < count; ++j) if (compare(input,saved)) ++hits;
        if (hits !== count) throw Error('bad repeat count');
        return (performance.now() - start) * 1e6 / count;
      };
      measure(a); measure(b);
      const before = [], after = [];
      for (let j = 0; j < 7; ++j) {
        if (j % 2) {after.push(measure(b)); before.push(measure(a));}
        else {before.push(measure(a)); after.push(measure(b));}
      }
      results.push({n, checked:n, baselineNs:median(before), candidateNs:median(after)});
    }
    return results;
  });
  assert.equal(rows.length,4);
  console.log('CHROME_SNAPSHOT_BYTES', browser.version(), JSON.stringify(rows));
} finally {
  await browser.close();
}
