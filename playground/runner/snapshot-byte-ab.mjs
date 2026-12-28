// SPDX-License-Identifier: MIT
import {chromium} from 'playwright-core';
import {readFile} from 'node:fs/promises';
import {strict as assert} from 'node:assert';

const browser = await chromium.launch({channel:'chrome'});
try {
  const page = await browser.newPage();
  const files = new Map(await Promise.all(['baseline','candidate','same-bytes'].map(async name =>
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
    const a = (await import('/baseline.mjs')).createLinkedMemo;
    const b = (await import('/candidate.mjs')).createLinkedMemo;
    const results = [];
    if (!crossOriginIsolated || typeof process !== 'undefined') throw Error('expected browser path');
    const median = times => times.sort((x,y) => x-y)[times.length >> 1];
    function runner(init, limit, moving) {
      const memory = new WebAssembly.Memory({initial:2, maximum:4, shared:true});
      const data = new Uint8Array(memory.buffer);
      const view = new DataView(memory.buffer);
      const pcs = Array.from({length:27}, (_,i) => BigInt(0x1000+i*4));
      const instructions = limit === 1 ? 1 : 4;
      const {imports, snapshot} = init({
        compile_snapshot(pc, ip, len, cp, op) {
          view.setUint32(cp, instructions, true);
          data.fill(Number(pc & 255n), op, op + 872);
          return 872;
        },
        take_consumed_bytes: () => 5,
        get_requested_branch_page: () => 0n,
        compile_snapshot_2page: () => 0,
      }, () => memory, {
        branchHints:true, twoPage:true, singleStepExactBytes:true, trackMissBreakdown:true,
      });
      const count = 32400;
      return () => {
        let total = 0;
        const start = performance.now();
        for (let j=0; j<count; ++j) {
          const off = moving ? (j%4)*4096 : 0;
          total += imports.compile_snapshot(pcs[j%27], 32+off, 960, 1536+off, 2048+off, 4096, limit);
          total += imports.take_consumed_bytes();
          if (data[2048+off+871] !== (j%27)*4 || view.getUint32(1536+off,true) !== instructions)
            throw Error('wrong replay destination or content');
        }
        const elapsed = performance.now()-start;
        if (snapshot.misses !== 27 || total !== count*877) throw Error('unexpected cache result');
        return elapsed*1e6/count;
      };
    }
    for (const limit of [1,64]) for (const moving of [false,true]) {
      const x = runner(a,limit,moving), y = runner(b,limit,moving);
      x(); y(); y(); x();
      const before = [], after = [];
      for (let j = 0; j < 9; ++j) {
        if (j % 2) {after.push(y()); before.push(x());}
        else {before.push(x()); after.push(y());}
      }
      results.push({limit, moving, baselineNs:median(before), candidateNs:median(after)});
    }
    return results;
  });
  assert.equal(rows.length,4);
  console.log('CHROME_STAGING', browser.version(), JSON.stringify(rows));
} finally {
  await browser.close();
}
