// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {createLinkedMemo} from './linked-memo.mjs';

const memory = new WebAssembly.Memory({initial: 2, maximum: 4});
const INPUT = 0x100;
const COUNT = 0x300;
const OUTPUT = 0x400;
const PAGE_PTR = 0x1000;
const PAGE_BYTES = 4096;
const TWO_PAGE_BRANCH_FLAG = 0x01000000;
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
    compile_snapshot_2page(pc, inputPtr, inputLength, pageBase, pagePtr, pageLength,
                           countPtr, outputPtr, capacity, limit, flags) {
      ++twoPageCalls;
      lastConsumed = 0;
      branchPage = 0n;
      if (arguments.length !== 11) return 0;
      if (((Number(flags) >>> 0) & TWO_PAGE_BRANCH_FLAG) === 0) {
        return this.compile_snapshot(pc, inputPtr, inputLength, countPtr, outputPtr, capacity, limit);
      }
      const bytes = new Uint8Array(targetMemory.buffer, inputPtr, inputLength);
      const page = new Uint8Array(targetMemory.buffer, pagePtr, pageLength);
      if (inputLength === 0 || pageLength !== PAGE_BYTES) return 0;
      if (bytes[0] === 0xe1) return -1;
      if (bytes[0] === 0xe2) {
        branchPage = 0x9000n;
        return 5;
      }
      if (bytes[0] === 0xe3) return -5;
      if (bytes[0] === 0xe4) return 0;
      if (capacity < MODULE.byteLength) return 0;
      new Uint8Array(targetMemory.buffer, outputPtr, MODULE.byteLength).set(MODULE);
      new DataView(targetMemory.buffer).setUint32(countPtr,
        bytes[0] === 0xe5 ? 1 : page[0] === 0xff ? 3 : 2, true);
      lastConsumed = bytes[0] === 0xe6 ? 0 : inputLength;
      return MODULE.byteLength;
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

function compileTwoPage(imports, {
  pc = 0x2340n,
  bytes = Uint8Array.from([1, 2, 3, 4]),
  pageBase = 0x9000n,
  pageBytes = new Uint8Array(PAGE_BYTES),
  limit = 8,
  capacity = 64,
  flags = TWO_PAGE_BRANCH_FLAG,
  inputPtr = INPUT,
  pagePtr = PAGE_PTR,
  countPtr = COUNT,
  outputPtr = OUTPUT,
} = {}, targetMemory = memory) {
  new Uint8Array(targetMemory.buffer, inputPtr, bytes.length).set(bytes);
  assert.equal(pageBytes.byteLength, PAGE_BYTES);
  new Uint8Array(targetMemory.buffer, pagePtr, PAGE_BYTES).set(pageBytes);
  return imports.compile_snapshot_2page(pc, inputPtr, bytes.length, pageBase, pagePtr,
    PAGE_BYTES, countPtr, outputPtr, capacity, limit, flags);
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
const defaultTwoPageCalls = mock.twoPageCalls;
assert.equal(compileTwoPage(imports), MODULE.byteLength);
assert.equal(compileTwoPage(imports), MODULE.byteLength);
assert.equal(mock.twoPageCalls, defaultTwoPageCalls + 2,
  'two-page memoization stays disabled by default');
assert.equal(snapshot.twoPageHits, 0);

// Staged two-page results are opt-in and keyed by both guest addresses, both
// byte sequences, flags, limit, and the current memory page count.
const twoPageMemory = new WebAssembly.Memory({initial: 2, maximum: 4});
const twoPageMock = mockImports(twoPageMemory);
const {imports:twoPageImports, snapshot:twoPageSnapshot} =
  createLinkedMemo(twoPageMock.imports, () => twoPageMemory, {twoPage:true});
const pageA = new Uint8Array(PAGE_BYTES);
pageA[0] = 0x11;
pageA[127] = 0x8a;
const twoPageArgs = {pc:0x2340n, pageBase:0x9000n, pageBytes:pageA};
assert.equal(twoPageSnapshot.twoPageEnabled, true);
assert.equal(compileTwoPage(twoPageImports, twoPageArgs, twoPageMemory), MODULE.byteLength);
assert.equal(twoPageMock.twoPageCalls, 1);
assert.equal(twoPageSnapshot.twoPageEntries, 1);
assert.deepEqual(new Uint8Array(twoPageMemory.buffer, OUTPUT, MODULE.byteLength), MODULE);
assert.equal(twoPageImports.take_consumed_bytes(), 4);
assert.equal(twoPageImports.get_requested_branch_page(), 0n);

const twoPageAltOutput = OUTPUT + 0x100;
const twoPageAltCount = COUNT + 4;
assert.equal(compileTwoPage(twoPageImports, {
  ...twoPageArgs, outputPtr:twoPageAltOutput, countPtr:twoPageAltCount,
}, twoPageMemory), MODULE.byteLength);
assert.equal(twoPageMock.twoPageCalls, 1, 'identical staged page should hit');
assert.deepEqual(new Uint8Array(twoPageMemory.buffer, twoPageAltOutput, MODULE.byteLength), MODULE);
assert.equal(new DataView(twoPageMemory.buffer).getUint32(twoPageAltCount, true), 2);
assert.equal(twoPageImports.take_consumed_bytes(), 4);
assert.equal(twoPageSnapshot.twoPageHits, 1);

assert.equal(compileTwoPage(twoPageImports, {
  ...twoPageArgs, bytes:Uint8Array.from([1, 2, 3, 5]),
}, twoPageMemory), MODULE.byteLength);
assert.equal(twoPageMock.twoPageCalls, 2, 'all input bytes participate in the key');
const pageB = pageA.slice();
pageB[127] ^= 1;
assert.equal(compileTwoPage(twoPageImports, {...twoPageArgs, pageBytes:pageB}, twoPageMemory), MODULE.byteLength);
assert.equal(twoPageMock.twoPageCalls, 3, 'all staged page bytes participate in the key');
assert.equal(compileTwoPage(twoPageImports, {...twoPageArgs, pageBase:0xa000n}, twoPageMemory), MODULE.byteLength);
assert.equal(twoPageMock.twoPageCalls, 4, 'page base participates in the key');
assert.equal(compileTwoPage(twoPageImports, {
  ...twoPageArgs, pageBase:0xa000n, flags:TWO_PAGE_BRANCH_FLAG | 1,
}, twoPageMemory), MODULE.byteLength);
assert.equal(twoPageMock.twoPageCalls, 5, 'all flags participate in the key');
assert.equal(compileTwoPage(twoPageImports, {
  ...twoPageArgs, pageBase:0xa000n, limit:9, flags:TWO_PAGE_BRANCH_FLAG | 1,
}, twoPageMemory), MODULE.byteLength);
assert.equal(twoPageMock.twoPageCalls, 6, 'instruction limit participates in the key');
twoPageMemory.grow(1);
assert.equal(compileTwoPage(twoPageImports, {
  ...twoPageArgs, pageBase:0xa000n, limit:9, flags:TWO_PAGE_BRANCH_FLAG | 1,
}, twoPageMemory), MODULE.byteLength);
assert.equal(twoPageMock.twoPageCalls, 7, 'memory page count participates in the key');

const beforeTwoPageCapacity = twoPageMock.twoPageCalls;
assert.equal(compileTwoPage(twoPageImports, {
  ...twoPageArgs, pageBase:0xa000n, limit:9, flags:TWO_PAGE_BRANCH_FLAG | 1, capacity:8,
}, twoPageMemory), 0);
assert.equal(twoPageMock.twoPageCalls, beforeTwoPageCapacity + 1,
  'a cached module larger than output capacity must reach the compiler');
assert.equal(twoPageImports.take_consumed_bytes(), 0);

// Both page staging and input can alias output. The wrapper snapshots bytes
// before the original import writes the module over those same locations.
const aliasPage = new Uint8Array(PAGE_BYTES).fill(0x5a);
const beforePageAlias = twoPageMock.twoPageCalls;
assert.equal(compileTwoPage(twoPageImports, {
  ...twoPageArgs, pc:0x2380n, pageBase:0xb000n, pageBytes:aliasPage,
  pagePtr:0x6000, outputPtr:0x6000,
}, twoPageMemory), MODULE.byteLength);
assert.equal(compileTwoPage(twoPageImports, {
  ...twoPageArgs, pc:0x2380n, pageBase:0xb000n, pageBytes:aliasPage,
  pagePtr:0x6000, outputPtr:0x6000,
}, twoPageMemory), MODULE.byteLength);
assert.equal(twoPageMock.twoPageCalls, beforePageAlias + 1, 'page/output alias remains reusable');
const aliasTwoPageInput = Uint8Array.from([9, 8, 7, 6]);
const beforeInputAlias = twoPageMock.twoPageCalls;
assert.equal(compileTwoPage(twoPageImports, {
  ...twoPageArgs, pc:0x23c0n, pageBase:0xc000n, bytes:aliasTwoPageInput,
  inputPtr:0x7000, outputPtr:0x7000,
}, twoPageMemory), MODULE.byteLength);
assert.equal(compileTwoPage(twoPageImports, {
  ...twoPageArgs, pc:0x23c0n, pageBase:0xc000n, bytes:aliasTwoPageInput,
  inputPtr:0x7000, outputPtr:0x7000,
}, twoPageMemory), MODULE.byteLength);
assert.equal(twoPageMock.twoPageCalls, beforeInputAlias + 1, 'input/output alias remains reusable');

const beforeTwoPageDecline = twoPageSnapshot.twoPageEntries;
const beforeBranchRequest = twoPageMock.twoPageCalls;
assert.equal(compileTwoPage(twoPageImports, {
  ...twoPageArgs, pc:0x2400n, pageBase:0xd000n,
  bytes:Uint8Array.from([0xe2, 2, 3, 4]),
}, twoPageMemory), 5);
assert.equal(twoPageMock.twoPageCalls, beforeBranchRequest + 1);
assert.equal(twoPageImports.get_requested_branch_page(), 0x9000n);
assert.equal(twoPageImports.take_consumed_bytes(), 0);
assert.equal(twoPageSnapshot.twoPageEntries, beforeTwoPageDecline,
  'need-branch-page controls are never cached');
for (const first of [0xe1, 0xe3, 0xe4, 0xe5, 0xe6]) {
  assert.equal(compileTwoPage(twoPageImports, {
    ...twoPageArgs, pc:0x2400n, pageBase:0xd000n,
    bytes:Uint8Array.from([first, 2, 3, 4]),
  }, twoPageMemory), first === 0xe1 ? -1 : first === 0xe3 ? -5 : first === 0xe4 ? 0 : MODULE.byteLength);
  assert.equal(twoPageImports.get_requested_branch_page(), 0n);
  assert.equal(twoPageImports.take_consumed_bytes(), first === 0xe5 ? 4 : 0);
  assert.equal(twoPageSnapshot.twoPageEntries, beforeTwoPageDecline,
    'errors, zero status, invalid decoded count, and empty consumed bytes are not cached');
}

const beforeFallback = twoPageMock.twoPageCalls;
const beforeFallbackSingle = twoPageMock.compiles;
assert.equal(compileTwoPage(twoPageImports, {...twoPageArgs, flags:0}, twoPageMemory), MODULE.byteLength);
assert.equal(twoPageMock.twoPageCalls, beforeFallback + 1);
assert.equal(twoPageMock.compiles, beforeFallbackSingle + 1,
  'non-staged requests preserve the original single-page fallback');
assert.equal(twoPageImports.take_consumed_bytes(), 4);
assert.equal(twoPageSnapshot.twoPageBypasses, 1);

const sharedTwoPageMemory = new WebAssembly.Memory({initial:2, maximum:4, shared:true});
const sharedTwoPageMock = mockImports(sharedTwoPageMemory);
const {imports:sharedTwoPageImports, snapshot:sharedTwoPageSnapshot} =
  createLinkedMemo(sharedTwoPageMock.imports, () => sharedTwoPageMemory, {twoPage:true});
assert.equal(compileTwoPage(sharedTwoPageImports, twoPageArgs, sharedTwoPageMemory), MODULE.byteLength);
assert.equal(compileTwoPage(sharedTwoPageImports, twoPageArgs, sharedTwoPageMemory), MODULE.byteLength);
assert.equal(sharedTwoPageMock.twoPageCalls, 1, 'shared memory page bytes compare exactly');
assert.equal(sharedTwoPageSnapshot.twoPageHits, 1);
sharedTwoPageMemory.grow(1);
assert.equal(compileTwoPage(sharedTwoPageImports, twoPageArgs, sharedTwoPageMemory), MODULE.byteLength);
assert.equal(sharedTwoPageMock.twoPageCalls, 2, 'shared memory growth invalidates old page-count keys');

twoPageSnapshot.clear();
const budgetPage = new Uint8Array(PAGE_BYTES);
for (let i = 0; i < 2050; ++i) {
  assert.equal(compileTwoPage(twoPageImports, {
    pc:0x500000n + BigInt(i) * 4n,
    pageBase:0x10000n + BigInt(i) * BigInt(PAGE_BYTES),
    pageBytes:budgetPage,
  }, twoPageMemory), MODULE.byteLength);
}
assert.ok(twoPageSnapshot.bytes <= 8 * 1024 * 1024);
assert.ok(twoPageSnapshot.twoPageEntries < 2050, 'two-page payload participates in the shared byte budget');
assert.equal(twoPageSnapshot.entries, twoPageSnapshot.twoPageEntries);

twoPageSnapshot.clear();
const repeatedPage = new Uint8Array(PAGE_BYTES).fill(0x34);
const beforeRepeatedCalls = twoPageMock.twoPageCalls;
const beforeRepeatedHits = twoPageSnapshot.twoPageHits;
for (let i = 0; i < 15000; ++i) {
  assert.equal(compileTwoPage(twoPageImports, {
    pc:0x4440n, pageBase:0x50000n, pageBytes:repeatedPage,
  }, twoPageMemory), MODULE.byteLength);
}
assert.equal(twoPageMock.twoPageCalls, beforeRepeatedCalls + 1,
  '15,000 identical staged-page requests invoke the compiler once');
assert.equal(twoPageSnapshot.twoPageHits, beforeRepeatedHits + 14999);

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
