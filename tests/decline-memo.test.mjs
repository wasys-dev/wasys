// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {Buffer} from 'node:buffer';
import {createDeclineMemo} from '../integration/perf/decline-memo.mjs';

const pc = 0x401234n;
const limit = 24;
const pages = 64;
const source = Uint8Array.from({length:64}, (_, i) => (i * 17 + 9) & 0xff);

const memo = createDeclineMemo();
assert.equal(memo.lookup(pc, source, limit, pages), false, 'first request misses');
assert.equal(memo.remember(pc, source, limit, pages), true);
assert.equal(memo.lookup(pc, source, limit, pages), true, 'exact key hits');

const changed = source.slice();
changed[31] ^= 0x80;
assert.equal(memo.lookup(pc, changed, limit, pages), false, 'changed byte misses');
assert.equal(memo.lookup(pc + 1n, source, limit, pages), false, 'different PC misses');
assert.equal(memo.lookup(pc, source, limit - 1, pages), false, 'different limit misses');
assert.equal(memo.lookup(pc, source, limit, pages + 1), false, 'different page count misses');
assert.equal(memo.lookup(pc, source, limit, pages), true, 'original remains cached');

// Buffer.subarray aliases its source. remember() must copy the viewed bytes.
const backing = Buffer.from([0xee, 0x12, 0x23, 0x34, 0x45, 0xdd]);
const view = backing.subarray(1, 5);
const saved = Uint8Array.from(view);
const bufferMemo = createDeclineMemo();
assert.equal(bufferMemo.remember(0x501000n, view, 8, 2), true);
backing.fill(0, 1, 5);
assert.equal(bufferMemo.lookup(0x501000n, saved, 8, 2), true,
  'stored key is independent of the original Buffer view');
assert.equal(bufferMemo.lookup(0x501000n, view, 8, 2), false,
  'mutated Buffer bytes do not match the stored key');

// Distinct requests eventually collide in the fixed direct-mapped table.
// Exact tuple and byte checks prevent a colliding hash from producing a hit.
const collisionMemo = createDeclineMemo();
const requests = [];
for (let i = 0; i <= collisionMemo.snapshot().slotCount; ++i) {
  const key = {
    pc:0x600000n + BigInt(i),
    bytes:Uint8Array.of(i & 0xff, (i >>> 8) & 0xff, 0xa5, 0x5a),
    limit:16,
    pages:32,
  };
  assert.equal(collisionMemo.remember(key.pc, key.bytes, key.limit, key.pages), true);
  requests.push(key);
}
assert(collisionMemo.snapshot().replacements > 0, 'fixed table replaced a collided bucket');
const latest = requests.at(-1);
assert.equal(collisionMemo.lookup(latest.pc, latest.bytes, latest.limit, latest.pages), true);
const evicted = requests.slice(0, -1).find(key =>
  !collisionMemo.lookup(key.pc, key.bytes, key.limit, key.pages));
assert(evicted, 'an overwritten colliding key misses instead of false-hitting');

const rejectedMemo = createDeclineMemo();
assert.equal(rejectedMemo.remember(pc, new Uint8Array(4097), limit, pages), false,
  'input larger than a page-sized snapshot is rejected');
assert.equal(rejectedMemo.snapshot().entries, 0);
if (typeof SharedArrayBuffer !== 'undefined') {
  assert.equal(rejectedMemo.remember(pc,
    new Uint8Array(new SharedArrayBuffer(8)), limit, pages), false,
  'shared input is rejected');
}

const snapshot = collisionMemo.snapshot();
assert(snapshot.entries <= snapshot.slotCount);
assert(snapshot.bytes <= snapshot.slotCount * snapshot.maxInputBytes);
assert(snapshot.allocatedBytes <= snapshot.capacityBytes,
  'fixed table backing remains within the 2-MiB cap');
assert.doesNotThrow(() => JSON.stringify(snapshot));
console.log(JSON.stringify({result:'DECLINE_MEMO_TEST_OK', snapshot,
  exactKey:memo.snapshot(), bufferCopy:bufferMemo.snapshot(),
  rejected:rejectedMemo.snapshot()}));
