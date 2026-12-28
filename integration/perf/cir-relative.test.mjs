// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {rebaseCir} from './cir-relative.mjs';

// Synthetic CIR3 wire image: header + one 64-bit Copy (r0 <- r1).
function copyCir(pc, length = 3n) {
  const bytes = new Uint8Array(56);
  const v = new DataView(bytes.buffer);
  v.setUint32(0, 0x33524943, true);
  v.setUint32(4, bytes.byteLength, true);
  v.setBigUint64(8, pc, true);
  v.setBigUint64(16, pc + length, true);
  v.setUint16(34, 1, true); // guest instructions
  v.setUint32(36, 1, true); // records
  bytes.set([2, 8, 0, 1, 0, 0], 40);
  return bytes;
}

const oldPc = 0x12345000n;
const newPc = 0x23456000n;
const backing = new Uint8Array(70).fill(0xcc);
const original = copyCir(oldPc);
backing.set(original, 7);
const input = backing.subarray(7, 63);
const rebased = rebaseCir(input, oldPc, newPc);
assert(rebased instanceof Uint8Array);
assert.notEqual(rebased.buffer, input.buffer);
assert.deepEqual(input, original, 'input is unchanged');
assert.deepEqual(rebased, copyCir(newPc));
rebased[40] = 0;
assert.deepEqual(input, original, 'output has its own storage');

function rejectByte(offset, value) {
  const bad = original.slice();
  bad[offset] = value;
  assert.equal(rebaseCir(bad, oldPc, newPc), null, `reject byte ${offset}`);
}

for (const [offset, value] of [
  [0, 0], [4, 55], [8, 0xff], [24, 1], [32, 1], [33, 1],
  [34, 2], [36, 2], [40, 1], [41, 4], [42, 16], [43, 16],
  [43, 0], [44, 1], [45, 1], [46, 1], [48, 1],
]) rejectByte(offset, value);

assert.equal(rebaseCir(original, oldPc + 1n, newPc), null);
assert.equal(rebaseCir(original, Number(oldPc), newPc), null);
assert.equal(rebaseCir(original, oldPc, 1n << 47n), null);
assert.equal(rebaseCir(original, oldPc, -1n), null);
assert.equal(rebaseCir(copyCir(oldPc, 0n), oldPc, newPc), null);
assert.equal(rebaseCir(copyCir(oldPc, 16n), oldPc, newPc), null);
assert.equal(rebaseCir(copyCir(0x1fffn, 3n), 0x1fffn, newPc), null);
assert.equal(rebaseCir(original, oldPc, 0x2fffn), null);
assert.equal(rebaseCir(original, oldPc, (1n << 47n) - 3n), null);
assert.equal(rebaseCir(original.subarray(1), oldPc, newPc), null);
assert.equal(rebaseCir(new Uint8Array(56).buffer, oldPc, newPc), null);

if (typeof SharedArrayBuffer !== 'undefined') {
  const shared = new Uint8Array(new SharedArrayBuffer(56));
  shared.set(original);
  assert.equal(rebaseCir(shared, oldPc, newPc), null);
}
const detached = original.slice();
structuredClone(detached.buffer, {transfer:[detached.buffer]});
assert.equal(rebaseCir(detached, oldPc, newPc), null);

console.log('CIR3 relative mock: PASS');
