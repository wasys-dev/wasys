// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {createLinkedMemo} from './linked-memo.mjs';

const memory = new WebAssembly.Memory({initial: 2, maximum: 4});
const INPUT = 0x100;
const COUNT = 0x300;
const OUTPUT = 0x400;
const MODULE = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 1, 2, 3, 4]);

function mockImports(targetMemory = memory) {
  let compiles = 0;
  let twoPageCalls = 0;
  let lastConsumed = 0;
  let branchPage = 0n;
  const imports = {
    compile_snapshot(pc, inputPtr, inputLength, countPtr, outputPtr, capacity, limit) {
      ++compiles;
      lastConsumed = 0;
      branchPage = 0n;
      const bytes = new Uint8Array(targetMemory.buffer, inputPtr, inputLength);
      if (inputLength === 0) return 0;
      if (bytes[0] === 0xe1) return -1;
      if (bytes[0] === 0xe2) {
        branchPage = 0x9000n;
        return 5;
      }
      if (bytes[0] === 0xe3) return -5;
      if (bytes[0] === 0xe4) return 0;
      if (capacity < MODULE.byteLength) return 0;
      new Uint8Array(targetMemory.buffer, outputPtr, MODULE.byteLength).set(MODULE);
      new DataView(targetMemory.buffer).setUint32(countPtr, bytes[0] === 0xe5 ? 1 : 2, true);
      lastConsumed = bytes[0] === 0xe6 ? 0 : inputLength;
      return MODULE.byteLength;
    },
    compile_snapshot_2page() {
      ++twoPageCalls;
      lastConsumed = 0;
      branchPage = 0n;
      return 0;
    },
    take_consumed_bytes() {
      const value = lastConsumed;
      lastConsumed = 0;
      return value;
    },
    get_requested_branch_page() {
      const value = branchPage;
      branchPage = 0n;
      return value;
    },
  };
  return {imports, get compiles() { return compiles; }, get twoPageCalls() { return twoPageCalls; }};
}

function putInput(bytes, targetMemory = memory) {
  new Uint8Array(targetMemory.buffer, INPUT, bytes.length).set(bytes);
}

function compile(imports, {pc = 0x1234n, bytes = Uint8Array.from([1, 2, 3, 4]), limit = 8, capacity = 64} = {}, targetMemory = memory) {
  putInput(bytes, targetMemory);
  return imports.compile_snapshot(pc, INPUT, bytes.length, COUNT, OUTPUT, capacity, limit);
}

const mock = mockImports();
const {imports, snapshot} = createLinkedMemo(mock.imports, () => memory);

// A hit returns copied output and telemetry without invoking the compiler.
assert.equal(compile(imports), MODULE.byteLength);
assert.equal(imports.take_consumed_bytes(), 4);
assert.equal(snapshot.entries, 1);
new Uint8Array(memory.buffer, OUTPUT, MODULE.byteLength).fill(0xaa);
new DataView(memory.buffer).setUint32(COUNT, 99, true);
const alternateOutput = OUTPUT + 0x100;
const alternateCount = COUNT + 4;
new Uint8Array(memory.buffer, alternateOutput, MODULE.byteLength).fill(0xaa);
new DataView(memory.buffer).setUint32(alternateCount, 99, true);
putInput(Uint8Array.from([1, 2, 3, 4]));
assert.equal(imports.compile_snapshot(0x1234n, INPUT, 4, alternateCount, alternateOutput, 64, 8), MODULE.byteLength);
assert.equal(mock.compiles, 1);
assert.deepEqual(new Uint8Array(memory.buffer, alternateOutput, MODULE.byteLength), MODULE);
assert.equal(new DataView(memory.buffer).getUint32(alternateCount, true), 2);
assert.equal(imports.take_consumed_bytes(), 4);
assert.equal(snapshot.hits, 1);

// Exact source bytes, PC, budget, and memory page count all participate in the key.
assert.equal(compile(imports, {bytes: Uint8Array.from([1, 2, 3, 5])}), MODULE.byteLength);
// This is a miss: this lean experiment keeps one last successful snapshot per PC.
assert.equal(compile(imports, {bytes: Uint8Array.from([1, 2, 3, 4])}), MODULE.byteLength);
assert.equal(compile(imports, {pc: 0x1235n}), MODULE.byteLength);
assert.equal(compile(imports, {limit: 9}), MODULE.byteLength);
assert.equal(mock.compiles, 5);
memory.grow(1);
assert.equal(compile(imports, {bytes: Uint8Array.from([1, 2, 3, 4])}), MODULE.byteLength);
assert.equal(mock.compiles, 6);

// Preserve the original key when output aliases the source buffer.
const aliasInput = Uint8Array.from([0x40, 5, 6, 7]);
const aliasPc = 0x2222n;
putInput(aliasInput);
const beforeAlias = mock.compiles;
assert.equal(imports.compile_snapshot(aliasPc, INPUT, aliasInput.length, COUNT, INPUT, 64, 8), MODULE.byteLength);
assert.equal(mock.compiles, beforeAlias + 1);
putInput(aliasInput);
assert.equal(imports.compile_snapshot(aliasPc, INPUT, aliasInput.length, COUNT, INPUT, 64, 8), MODULE.byteLength);
assert.equal(mock.compiles, beforeAlias + 1);

// Declined and special statuses, empty/oversized input, and one-instruction
// outputs never become memo entries.
const beforeDeclines = snapshot.entries;
for (const first of [0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6]) {
  assert.equal(compile(imports, {bytes: Uint8Array.from([first, 2, 3, 4])}),
    first === 0xe1 ? -1 : first === 0xe2 ? 5 : first === 0xe3 ? -5 : first === 0xe4 ? 0 : MODULE.byteLength);
  if (first === 0xe2) assert.equal(imports.get_requested_branch_page(), 0x9000n);
  if (first !== 0xe2) assert.equal(imports.get_requested_branch_page(), 0n);
  assert.equal(imports.take_consumed_bytes(), first === 0xe5 ? 4 : 0);
}
assert.equal(compile(imports, {bytes: new Uint8Array()}), 0);
assert.equal(compile(imports, {bytes: new Uint8Array(4097)}), MODULE.byteLength);
assert.equal(compile(imports, {limit: 1}), MODULE.byteLength);
assert.equal(snapshot.entries, beforeDeclines);

// A two-page call always reaches the original import and clears stale telemetry.
assert.equal(compile(imports), MODULE.byteLength);
assert.equal(imports.compile_snapshot_2page(), 0);
assert.equal(mock.twoPageCalls, 1);
assert.equal(imports.take_consumed_bytes(), 0);

// A cached block still respects the caller's current output capacity.
assert.equal(compile(imports), MODULE.byteLength);
const countBeforeSmallCapacity = mock.compiles;
assert.equal(compile(imports, {capacity: 8}), 0);
assert.equal(mock.compiles, countBeforeSmallCapacity + 1);

// Input plus output payload stays bounded independently of entry count.
for (let i = 0; i < 2050; ++i) {
  const bytes = new Uint8Array(4096);
  bytes.fill(i & 255);
  bytes[0] = 0x40;
  assert.equal(compile(imports, {pc: 0x400000n + BigInt(i) * 4096n, bytes}), MODULE.byteLength);
}
assert.ok(snapshot.bytes <= 8 * 1024 * 1024);
assert.ok(snapshot.entries < 2050);
snapshot.clear();

// Entry count stays bounded under many unique PCs.
for (let i = 0; i < 4097; ++i) {
  assert.equal(compile(imports, {pc: 0x10000n + BigInt(i) * 4n}), MODULE.byteLength);
}
assert.equal(snapshot.entries, 4096);
assert.ok(snapshot.bytes <= 8 * 1024 * 1024);

// A hit refreshes true LRU order. Touch PC 0, insert one new PC, and ensure
// PC 1 is evicted while the touched PC remains reusable.
snapshot.clear();
const lruBase = 0x200000n;
for (let i = 0; i < 4096; ++i)
  assert.equal(compile(imports, {pc:lruBase + BigInt(i) * 4n}), MODULE.byteLength);
const beforeLruTouch = mock.compiles;
assert.equal(compile(imports, {pc:lruBase}), MODULE.byteLength);
assert.equal(mock.compiles, beforeLruTouch);
assert.equal(compile(imports, {pc:lruBase + 4096n * 4n}), MODULE.byteLength);
assert.equal(snapshot.entries, 4096);
const beforeLruProbe = mock.compiles;
assert.equal(compile(imports, {pc:lruBase}), MODULE.byteLength);
assert.equal(mock.compiles, beforeLruProbe, 'recently touched PC should remain in the LRU');
assert.equal(compile(imports, {pc:lruBase + 4n}), MODULE.byteLength);
assert.equal(mock.compiles, beforeLruProbe + 1, 'least recently used PC should be recompiled');

// Buffer.compare accepts shared-memory views and preserves their bounds.
const sharedMemory = new WebAssembly.Memory({initial:2, maximum:4, shared:true});
const sharedMock = mockImports(sharedMemory);
const {imports:sharedImports, snapshot:sharedSnapshot} =
  createLinkedMemo(sharedMock.imports, () => sharedMemory);
const sharedBytes = Uint8Array.from([9, 8, 7, 6]);
assert.equal(compile(sharedImports, {pc:0x3300n, bytes:sharedBytes}, sharedMemory), MODULE.byteLength);
assert.equal(compile(sharedImports, {pc:0x3300n, bytes:sharedBytes}, sharedMemory), MODULE.byteLength);
assert.equal(sharedMock.compiles, 1);
assert.equal(sharedSnapshot.hits, 1);
sharedMemory.grow(1);
assert.equal(compile(sharedImports, {pc:0x3300n, bytes:sharedBytes}, sharedMemory), MODULE.byteLength);
assert.equal(sharedMock.compiles, 2, 'shared memory page count remains part of the key');
assert.equal(sharedSnapshot.entries, 1);

snapshot.clear();
assert.equal(snapshot.entries, 0);
assert.equal(snapshot.bytes, 0);
console.log('linked memo mock: PASS');
