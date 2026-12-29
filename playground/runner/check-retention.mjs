// SPDX-License-Identifier: MIT
// Run from playground: node runner/check-retention.mjs ../policy/runtime
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

assert(process.argv[2], 'pass the policy runtime directory');
const runtime = resolve(process.argv[2]);
const {createLinkedMemo} = await import(pathToFileURL(resolve(runtime, 'linked-memo.mjs')));
const {createBoundedModuleReuse} = await import(pathToFileURL(resolve(runtime, 'bounded-module-reuse.mjs')));

const INPUT = 0x100, COUNT = 0x200, OUTPUT = 0x400, PAGE = 0x3000;
const PAGE_BYTES = 4096, CAPACITY = 0x2000, TWO_PAGE = 0x01000000;

function uleb(value) {
  const bytes = [];
  do {
    const low = value & 127;
    value >>>= 7;
    bytes.push(low | (value ? 128 : 0));
  } while (value);
  return bytes;
}

// A valid Wasm module whose custom section records every compile dependency.
// This lets the oracle compare bytes, including the last byte of page 2.
function moduleFor({pc, input, limit, pages, pageBase = 0n, page = null, flags = 0}) {
  const metadata = new Uint8Array(1 + 8 + 4 + 4 + 8 + 4 + 4 + input.length + (page?.length ?? 0));
  const view = new DataView(metadata.buffer);
  let p = 0;
  metadata[p++] = page ? 2 : 1;
  view.setBigUint64(p, BigInt(pc), true); p += 8;
  view.setUint32(p, limit, true); p += 4;
  view.setUint32(p, pages, true); p += 4;
  view.setBigUint64(p, BigInt(pageBase), true); p += 8;
  view.setUint32(p, flags >>> 0, true); p += 4;
  view.setUint32(p, input.length, true); p += 4;
  metadata.set(input, p); p += input.length;
  if (page) metadata.set(page, p);
  const size = uleb(metadata.length + 2);
  const bytes = new Uint8Array(8 + 1 + size.length + 2 + metadata.length);
  bytes.set([0, 97, 115, 109, 1, 0, 0, 0, 0], 0);
  bytes.set(size, 9);
  bytes.set([1, 112], 9 + size.length); // custom section name: p
  bytes.set(metadata, 11 + size.length);
  return bytes;
}

function inputFor(id) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setUint32(0, id, true);
  bytes.set([0x41, 0x42, 0x43, 0x44], 4);
  return bytes;
}

function makeHarness(protectRecurring) {
  const memory = new WebAssembly.Memory({initial:1, maximum:2});
  let compiles = 0, consumed = 0;
  function emit(request, countPtr, outputPtr, capacity) {
    ++compiles;
    consumed = 0;
    const bytes = moduleFor(request);
    if (bytes.length > capacity) return 0;
    new Uint8Array(memory.buffer, outputPtr, bytes.length).set(bytes);
    new DataView(memory.buffer).setUint32(countPtr, 2, true);
    consumed = request.input.length;
    return bytes.length;
  }
  const raw = {
    compile_snapshot(pc, ptr, length, countPtr, outputPtr, capacity, limit) {
      return emit({pc, input:new Uint8Array(memory.buffer, ptr, length), limit,
        pages:memory.buffer.byteLength / 65536}, countPtr, outputPtr, capacity);
    },
    compile_snapshot_2page(pc, ptr, length, pageBase, pagePtr, pageLength,
                           countPtr, outputPtr, capacity, limit, flags) {
      return emit({pc, input:new Uint8Array(memory.buffer, ptr, length), limit,
        pages:memory.buffer.byteLength / 65536, pageBase, flags,
        page:new Uint8Array(memory.buffer, pagePtr, pageLength)}, countPtr, outputPtr, capacity);
    },
    take_consumed_bytes() { const n = consumed; consumed = 0; return n; },
    get_requested_branch_page() { return 0n; },
  };
  const {imports, snapshot} = createLinkedMemo(raw, () => memory, {
    expanded:true, twoPage:true, shortBlocks:true, singleStepExactBytes:true, protectRecurring,
  });
  function request({pc, input, limit = 8, page = null, pageBase = 0x9000n, flags = TWO_PAGE}, expectCompile) {
    new Uint8Array(memory.buffer, INPUT, input.length).set(input);
    if (page) new Uint8Array(memory.buffer, PAGE, page.length).set(page);
    const pages = memory.buffer.byteLength / 65536;
    const expected = moduleFor(page ? {pc, input, limit, pages, pageBase, page, flags} :
      {pc, input, limit, pages});
    const before = compiles;
    const length = page
      ? imports.compile_snapshot_2page(pc, INPUT, input.length, pageBase, PAGE, PAGE_BYTES,
          COUNT, OUTPUT, CAPACITY, limit, flags)
      : imports.compile_snapshot(pc, INPUT, input.length, COUNT, OUTPUT, CAPACITY, limit);
    const compiled = compiles !== before;
    if (expectCompile !== undefined) assert.equal(compiled, expectCompile, 'unexpected compile/hit');
    assert.equal(length, expected.length);
    assert.deepEqual(new Uint8Array(memory.buffer, OUTPUT, length), expected,
      'memo output differs from a fresh compile');
    assert.equal(new DataView(memory.buffer).getUint32(COUNT, true), 2);
    assert.equal(imports.take_consumed_bytes(), input.length);
    assert.equal(imports.get_requested_branch_page(), 0n);
    return compiled;
  }
  return {memory, snapshot, request};
}

function checkBudget(snapshot) {
  assert(snapshot.entries <= snapshot.maxEntries, 'entry budget exceeded');
  assert(snapshot.bytes <= snapshot.maxPayloadBytes, 'byte budget exceeded');
  assert(snapshot.entries >= 0 && snapshot.bytes >= 0);
}

function runTrace(protectRecurring) {
  const {memory, snapshot, request} = makeHarness(protectRecurring);
  const hot = 32;
  const item = id => ({pc:0x100000n + BigInt(id) * 16n, input:inputFor(id)});
  // Repeated hits make these entries eligible for protection before the
  // one-off stream exceeds the entire cache, not just its probationary part.
  for (let pass = 0; pass < 4; ++pass)
    for (let id = 0; id < hot; ++id) request(item(id), pass === 0);
  const cold = snapshot.maxEntries + 1024;
  for (let id = hot; id < hot + cold; ++id) {
    request(item(id), true);
    if ((id & 1023) === 0) checkBudget(snapshot);
  }
  checkBudget(snapshot);
  assert(snapshot.capacityEvictions > 0, 'trace did not cause eviction');
  let retained = 0;
  for (let id = 0; id < hot; ++id) if (!request(item(id))) ++retained;
  const evictions = snapshot.capacityEvictions;

  // The same PC is not enough: alter the last input byte, then the limit.
  const original = item(0);
  const changed = original.input.slice();
  changed[changed.length - 1] ^= 0x80;
  request({...original, input:changed}, true);
  request({...original, input:changed}, false);
  request({...original, input:changed, limit:9}, true);
  request({...original, input:changed, limit:9}, false);

  const page = new Uint8Array(PAGE_BYTES).fill(0x5a);
  const two = {pc:0x800000n, input:inputFor(777), page, pageBase:0x9000n, flags:TWO_PAGE};
  request(two, true);
  request(two, false);
  const changedPage = page.slice();
  changedPage[PAGE_BYTES - 1] ^= 1;
  request({...two, page:changedPage}, true);
  request({...two, page:changedPage}, false);
  request({...two, page:changedPage, flags:TWO_PAGE | 1}, true);
  request({...two, page:changedPage, flags:TWO_PAGE | 1}, false);
  request({...two, page:changedPage, pageBase:0xa000n}, true);
  request({...two, page:changedPage, pageBase:0xa000n}, false);

  memory.grow(1);
  request({...two, page:changedPage, pageBase:0xa000n}, true);
  request({...two, page:changedPage, pageBase:0xa000n}, false);
  checkBudget(snapshot);
  snapshot.clear();
  assert.equal(snapshot.entries, 0);
  assert.equal(snapshot.bytes, 0);
  assert.equal(snapshot.twoPageEntries, 0);
  request({...two, page:changedPage, pageBase:0xa000n}, true);
  request({...two, page:changedPage, pageBase:0xa000n}, false);
  snapshot.clear();
  assert.equal(snapshot.entries, 0);
  assert.equal(snapshot.bytes, 0);
  return {protectRecurring, hot, cold, retained, evictions, hits:snapshot.hits};
}

function checkModules() {
  // Each fixture is a valid Wasm module differing only in the last byte.
  const fixture = id => Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 0, 3, 1, 120, id);
  const cache = createBoundedModuleReuse({maxEntries:2, maxBytes:39, maxSingleBytes:13});
  const add = id => {
    const bytes = fixture(id);
    const ticket = cache.lookup(bytes);
    assert.equal(ticket.module, undefined);
    const module = cache.construct(ticket, bytes);
    assert(cache.publish(ticket, module));
    return module;
  };
  const first = add(1);
  const second = add(2);
  assert.notEqual(first, second);
  assert.equal(cache.lookup(fixture(1)).module, first);
  assert.equal(cache.lookup(fixture(2)).module, second);
  assert.equal(cache.lookup(fixture(3)).module, undefined);
  assert.equal(cache.lookup(fixture(1)).module, first);
  add(3);
  assert.equal(cache.lookup(fixture(2)).module, undefined, 'least recent module must be evicted');
  assert.equal(cache.lookup(fixture(1)).module, first);
  const bytes = fixture(4);
  const ticket = cache.lookup(bytes);
  bytes[bytes.length - 1] = 5;
  const fourth = cache.construct(ticket, bytes);
  assert(cache.publish(ticket, fourth));
  assert.equal(cache.lookup(fixture(4)).module, fourth, 'miss ticket owns its bytes');
  assert.equal(cache.lookup(bytes).module, undefined, 'changed bytes cannot reuse the old module');
  const stats = cache.snapshot();
  assert(stats.entries <= stats.maxEntries && stats.bytes <= stats.maxBytes && stats.evictions > 0);
  cache.clear();
  assert.equal(cache.snapshot().entries, 0);
  assert.equal(cache.snapshot().bytes, 0);
  assert.equal(cache.lookup(fixture(4)).module, undefined);
  const afterClear = add(4);
  assert.notEqual(afterClear, fourth);
  cache.clear();
}

const plain = runTrace(false);
const protectedRun = runTrace(true);
assert.equal(plain.retained, 0, 'plain LRU should lose the hot set under this trace');
assert(protectedRun.retained > plain.retained, 'recurring protection did not retain any hot entries');
checkModules();
console.log(JSON.stringify({check:'retention', plain, protected:protectedRun, modules:'passed'}));
