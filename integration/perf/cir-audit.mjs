// SPDX-License-Identifier: MIT
// Compare independently compiled outputs. No observed or predicted bytes
// from this diagnostic may be installed in the running VM.
import assert from 'node:assert/strict';
import {rebaseCir} from './cir-relative.mjs';

export function createAudit() {
  const counts = {pairs:0, declinedBoth:0, asymmetric:0, differentShape:0,
    bodyChanges:0, exitsNotRelative:0, headerOnly:0, provenCopy:0, byTerm:{}};
  function compare(old, fresh) {
    ++counts.pairs;
    const x = old.cir, y = fresh.cir;
    if (!x && !y) { ++counts.declinedBoth; return; }
    if (!x || !y) { ++counts.asymmetric; return; }
    const src = old.args[0], dst = fresh.args[0];
    const a = new DataView(x.buffer,x.byteOffset,x.byteLength);
    const b = new DataView(y.buffer,y.byteOffset,y.byteLength);
    assert.equal(a.getBigUint64(8,true),src);
    assert.equal(b.getBigUint64(8,true),dst);
    const term = x[32];
    counts.byTerm[term] = (counts.byTerm[term] ?? 0) + 1;
    const predicted = rebaseCir(x,src,dst);
    if (predicted) {
      assert.equal(Buffer.compare(predicted,y),0);
      assert.equal(old.consumed,fresh.consumed);
      ++counts.provenCopy;
    }
    if (x.length !== y.length || old.consumed !== fresh.consumed ||
        Buffer.compare(x.subarray(32,40),y.subarray(32,40))) {
      ++counts.differentShape;
      return;
    }
    if (Buffer.compare(x.subarray(40),y.subarray(40))) { ++counts.bodyChanges; return; }
    for (const offset of [16,24]) {
      const u = a.getBigUint64(offset,true), v = b.getBigUint64(offset,true);
      if (u === 0n && v === 0n) continue;
      if (v-u !== dst-src) { ++counts.exitsNotRelative; return; }
    }
    ++counts.headerOnly;
  }
  return {counts,compare};
}
