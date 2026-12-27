// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {createCirMemo} from './cir-memo.mjs';

function sourceBytes(seed, length = 64) {
  return Uint8Array.from({length}, (_, i) => (seed + i * 13) & 0xff);
}

function cirBytes(pc, seed = 0x5a, length = 48) {
  const cir = new Uint8Array(length);
  cir.set([0x43, 0x49, 0x52, 0x33]);
  const header = new DataView(cir.buffer);
  header.setUint32(4, length, true);
  header.setBigUint64(8, pc, true);
  cir.fill(seed, 16);
  return cir;
}

function remember(memo, pc, bytes, limit, pages, cir = cirBytes(pc)) {
  return memo.remember(pc, bytes, limit, pages, {
    cir,
    consumedBytes:bytes.byteLength,
    decoded:1,
  });
}

const pc = 0x401234n;
const limit = 24;
const pages = 64;
const bytes = sourceBytes(0x21);
const memo = createCirMemo();
assert.equal(memo.lookup(pc, bytes, limit, pages), null, 'first request misses');
assert(remember(memo, pc, bytes, limit, pages));

// The native comparison must honor the exact byteOffset/byteLength view.
const backing = new Uint8Array(bytes.length + 9).fill(0xee);
backing.set(bytes, 4);
const view = backing.subarray(4, 4 + bytes.length);
const firstHit = memo.lookup(pc, view, limit, pages);
assert(firstHit);
assert.deepEqual(firstHit.cir, cirBytes(pc));

// A one-byte change is a negative control and must miss despite same PC.
const changed = bytes.slice();
changed[17] ^= 0x80;
assert.equal(memo.lookup(pc, changed, limit, pages), null, 'changed input must miss');
assert(memo.lookup(pc, bytes, limit, pages), 'original complete snapshot still hits');

// PC, instruction budget, and memory page count are all part of the key.
assert.equal(memo.lookup(pc + 1n, bytes, limit, pages), null, 'different PC must miss');
assert.equal(memo.lookup(pc, bytes, limit - 1, pages), null, 'different limit must miss');
assert.equal(memo.lookup(pc, bytes, limit, pages + 1), null, 'different pages must miss');
assert(memo.lookup(pc, bytes, limit, pages), 'full original key must hit again');

// A miss captures source bytes before the caller's compile step. If that
// source view changes before remember(), the artifact is rejected as stale.
const earlyMemo = createCirMemo();
const earlyBytes = sourceBytes(0x41);
assert.equal(earlyMemo.lookup(pc, earlyBytes, limit, pages), null);
earlyBytes[0] ^= 0xff;
assert.equal(remember(earlyMemo, pc, earlyBytes, limit, pages, cirBytes(pc, 0x3c)), null);
assert.equal(earlyMemo.snapshot().entries, 0);
assert.equal(earlyMemo.snapshot().rejectionReasons.remember_key_changed, 1);

// A single PC retains only its latest input/control tuple.
const replacementMemo = createCirMemo();
const replacementA = sourceBytes(0x11);
const replacementB = sourceBytes(0x91);
assert.equal(replacementMemo.lookup(pc, replacementA, limit, pages), null);
assert(remember(replacementMemo, pc, replacementA, limit, pages));
assert.equal(replacementMemo.lookup(pc, replacementB, limit, pages), null);
assert(remember(replacementMemo, pc, replacementB, limit, pages, cirBytes(pc, 0x7b)));
assert.equal(replacementMemo.snapshot().entries, 1);
assert.equal(replacementMemo.snapshot().replacements, 1);
assert.equal(replacementMemo.lookup(pc, replacementA, limit, pages), null);
assert(replacementMemo.lookup(pc, replacementB, limit, pages));
const otherPc = pc + 9n;
const otherBytes = sourceBytes(0x37);
assert.equal(replacementMemo.lookup(otherPc, otherBytes, limit, pages), null);
assert(remember(replacementMemo, otherPc, otherBytes, limit, pages, cirBytes(otherPc)));
assert.equal(replacementMemo.snapshot().entries, 2, 'different PCs retain separate entries');
assert(replacementMemo.lookup(pc, replacementB, limit, pages));
assert(replacementMemo.lookup(otherPc, otherBytes, limit, pages));

// Result bytes are isolated from the cached CIR snapshot.
firstHit.cir.fill(0);
assert.deepEqual(memo.lookup(pc, bytes, limit, pages).cir, cirBytes(pc));

// Shared source/CIR views are refused, and detached/empty inputs fail closed.
if (typeof SharedArrayBuffer !== 'undefined') {
  const sharedInput = new Uint8Array(new SharedArrayBuffer(bytes.length));
  sharedInput.set(bytes);
  assert.equal(memo.lookup(pc, sharedInput, limit, pages), null);
  const sharedCir = new Uint8Array(new SharedArrayBuffer(48));
  sharedCir.set(cirBytes(pc));
  assert.equal(remember(memo, pc, bytes, limit, pages, sharedCir), null);
  assert.equal(memo.snapshot().rejectionReasons.lookup_shared_input, 1);
  assert.equal(memo.snapshot().rejectionReasons.shared_cir, 1);
}
const detachedBuffer = new ArrayBuffer(16);
const detachedView = new Uint8Array(detachedBuffer);
structuredClone(detachedBuffer, {transfer:[detachedBuffer]});
assert.equal(memo.lookup(pc, detachedView, limit, pages), null);

// CIR header and decoded-budget checks remain in force.
const invalidMemo = createCirMemo();
assert.equal(invalidMemo.lookup(pc, bytes, limit, pages), null);
const malformed = cirBytes(pc);
malformed[8] ^= 1;
assert.equal(remember(invalidMemo, pc, bytes, limit, pages, malformed), null);
assert.equal(invalidMemo.snapshot().entries, 0);

const snapshot = memo.snapshot();
assert.equal(snapshot.slotCount, 4096);
assert.equal(snapshot.storageLimitBytes, 8 * 1024 * 1024);
assert(snapshot.hits >= 4);
assert(snapshot.misses >= 5);
assert(snapshot.storageBytes <= snapshot.storageLimitBytes);
assert(snapshot.entries <= snapshot.slotCount);
assert.doesNotThrow(() => JSON.stringify(snapshot));

// Expanded opt-in capacity retains more than the original 4096 slots without
// eviction while preserving the same exact key and result checks.
const expandedMemo = createCirMemo({expanded:true});
for (let i = 0; i < 4097; ++i) {
  const expandedPc = 0x500000n + BigInt(i * 16);
  const expandedBytes = sourceBytes(i & 0xff);
  assert.equal(expandedMemo.lookup(expandedPc, expandedBytes, limit, pages), null);
  assert(remember(expandedMemo, expandedPc, expandedBytes, limit, pages));
}
const expandedSnapshot = expandedMemo.snapshot();
assert.equal(expandedSnapshot.slotCount, 16 * 1024);
assert.equal(expandedSnapshot.storageLimitBytes, 16 * 1024 * 1024);
assert.equal(expandedSnapshot.entries, 4097);
assert.equal(expandedSnapshot.evictions, 0);
assert(expandedMemo.lookup(0x500000n, sourceBytes(0), limit, pages),
  'the oldest expanded entry remains available');

console.log(JSON.stringify({result:'CIR_MEMO_MOCK_OK', snapshot,
  replacement:replacementMemo.snapshot(), stale:earlyMemo.snapshot(),
  expanded:expandedSnapshot}));
