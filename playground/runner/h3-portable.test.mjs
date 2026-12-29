// SPDX-License-Identifier: MIT
// CIR3 record payloads captured from CI run 162611667993. Proof masks are
// supplied by the test; compiler proof generation is checked separately.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createPortableCir} from './h3-portable.mjs';

const fixtures = {
  jcc: {
    pc: 0x55558f573f16n, consumed: 7,
    guest: '48837d8800750c488d3d562d0600e853b6ffff488d3d652d0600837b040075ee488b05b3e6070041c60700488b580848',
    cir: [
      '4349523358000000163f578f555500001d3f578f55550000293f578f555500000205020003000000',
      '030812050001000088ffffffffffffff',
      '0c081112000000000000000000000000',
      '04081011000f00000000000000000000'
    ].join(''),
  },
  ret: {
    pc: 0x55558f56e75dn, consumed: 13,
    guest: '488d1418488955085b5d415cc3488b057f3e0800488b10488917488b5008488b401848895708488947104889f7e949ff',
    cir: [
      '43495233a80000005de7568f55550000000000000000000000000000000000000400060008000000',
      '03080200030000000000000000000000',
      '0d080005020100000800000000000000',
      '0c080304000000000000000000000000',
      '03080404000100000800000000000000',
      '0c080504000000000000000000000000',
      '03080404000100000800000000000000',
      '0c080c04000000000000000000000000',
      '03080404000100000800000000000000'
    ].join(''),
  },
  jmp: {
    pc: 0x55558f573fb9n, consumed: 17,
    guest: '48891d68e50700b2036a0358e9f0080000488b45888078180074234183fe09751d488b4588488b40088038197507e801',
    cir: [
      '43495233a8000000b93f578f55550000ca3f578f55550000ba48578f555500000100050008000000',
      '010812000001000028255f8f55550000',
      '0d080012030000000000000000000000',
      '01081200000100000300000000000000',
      '12080202120100000800000000000000',
      '0d08000412010000f8ffffffffffffff',
      '04080404000100000800000000000000',
      '0c080004000000000000000000000000',
      '03080404000100000800000000000000'
    ].join(''),
  },
};

const LIMIT = 32, PAGES = 512, DELTA = 0x100000n;
function dv(b) { return new DataView(b.buffer, b.byteOffset, b.byteLength); }
function fixture(kind) {
  const f = fixtures[kind];
  const bytes = new Uint8Array(Buffer.from(f.guest, 'hex'));
  const cir = new Uint8Array(Buffer.from(f.cir, 'hex'));
  const d = dv(cir);
  // The captured post-RA direct jump has a nonzero unused fallthrough and
  // crosses a page. Model the pre-RA proof's zero fallthrough and an in-page
  // target while retaining the captured record payload.
  if (kind === 'jmp') {
    d.setBigUint64(16, 0n, true);
    d.setBigUint64(24, f.pc + 24n, true);
    dv(bytes).setInt32(13, 7, true);
  }
  return {pc:f.pc, bytes, cir, consumed:f.consumed, mask:{ret:1,jmp:5,jcc:7}[kind]};
}
function remember(cache, f) {
  return cache.remember(f.pc, f.bytes, LIMIT, PAGES, f.cir, f.consumed, f.mask);
}

test('portable CIR3 rebases only the proven header fields', () => {
  for (const kind of ['ret', 'jmp', 'jcc']) {
    const f = fixture(kind), cache = createPortableCir();
    const before = new Uint8Array(f.cir);
    assert.equal(remember(cache, f), true, kind);
    const same = cache.lookup(f.pc, f.bytes, LIMIT, PAGES);
    assert.equal(same.sourcePC, f.pc);
    assert.deepEqual(same.cir, before);
    const hit = cache.lookup(f.pc + DELTA, f.bytes, LIMIT, PAGES);
    assert.equal(hit.sourcePC, f.pc);
    assert.equal(hit.consumed, f.consumed);
    const d = dv(hit.cir), old = dv(before);
    assert.equal(d.getBigUint64(8, true), f.pc + DELTA);
    assert.equal(d.getBigUint64(16, true), f.mask & 2 ? old.getBigUint64(16, true) + DELTA : 0n);
    assert.equal(d.getBigUint64(24, true), f.mask & 4 ? old.getBigUint64(24, true) + DELTA : 0n);
    assert.deepEqual(hit.cir.subarray(40), before.subarray(40));
    assert.equal(cache.snapshot().samePC, 1);
    assert.equal(cache.snapshot().diffPC, 1);
  }
});

test('reject invalid proofs, masks and page boundaries', () => {
  const f = fixture('jcc'), cache = createPortableCir();
  for (const mask of [0, 1, 3, 5, 6, 8, undefined])
    assert.equal(remember(cache, {...f, mask}), false);
  for (const change of [
    d => d.setUint32(0, 0, true),
    d => d.setUint32(4, 40, true),
    d => d.setBigUint64(8, f.pc + 1n, true),
    d => d.setBigUint64(24, 1n << 47n, true),
    d => d.setBigUint64(16, (f.pc & ~4095n) + 4096n, true),
    d => d.setUint8(33, 16),
    d => d.setUint32(36, 0xffffffff, true),
  ]) {
    const cir = new Uint8Array(f.cir);
    change(dv(cir));
    assert.equal(remember(cache, {...f, cir}), false);
  }
  assert.equal(cache.remember(f.pc, f.bytes, LIMIT, PAGES, f.cir, 0, 7), false);
  assert.equal(cache.remember(f.pc, f.bytes, LIMIT, PAGES, f.cir, f.bytes.length + 1, 7), false);
  assert.equal(cache.remember((f.pc & ~4095n) + 4095n, new Uint8Array(2),
    LIMIT, PAGES, f.cir, 1, 7), false);
  assert.equal(cache.lookup((1n << 47n), f.bytes, LIMIT, PAGES), null);
  assert.equal(cache.snapshot().entries, 0);
});

test('authorization uses page offset, request parameters and the entire decode window', () => {
  const f = fixture('ret'), cache = createPortableCir();
  assert.equal(remember(cache, f), true);
  const changed = new Uint8Array(f.bytes);
  changed[f.consumed - 1] ^= 1;
  assert.equal(cache.lookup(f.pc + DELTA, changed, LIMIT, PAGES), null);
  changed[f.consumed - 1] ^= 1;
  changed[f.consumed] ^= 1;
  assert.equal(cache.lookup(f.pc + DELTA, changed, LIMIT, PAGES), null);
  assert.equal(cache.lookup(f.pc + DELTA + 1n, f.bytes, LIMIT, PAGES), null);
  assert.equal(cache.lookup(f.pc + DELTA, f.bytes, LIMIT - 1, PAGES), null);
  assert.equal(cache.lookup(f.pc + DELTA, f.bytes, LIMIT, PAGES + 1), null);
  assert.equal(cache.lookup(f.pc + DELTA, f.bytes.subarray(0, f.bytes.length - 1), LIMIT, PAGES), null);
});

test('body fixups require explicit valid Const64 descriptors and stay owned', () => {
  const f = fixture('ret'), cache = createPortableCir();
  // Model a compiler-certified EntrypointOffset materialization in record 0.
  const d = dv(f.cir);
  f.cir[40] = 1; f.cir[41] = 8; f.cir[43] = 0; f.cir[44] = 0; f.cir[45] = 1;
  d.setUint16(46, 0, true);
  d.setBigUint64(48, f.pc + 0x2000n, true);
  const fixups = [{offset:48, width:8}];
  const put = descriptors => cache.remember(f.pc, f.bytes, LIMIT, PAGES, f.cir, f.consumed, 1, descriptors);
  for (const descriptors of [[{offset:49,width:8}], [{offset:48,width:4}],
    [{offset:48,width:8},{offset:48,width:8}], [{offset:8,width:8}]])
    assert.equal(put(descriptors), false);
  assert.equal(put(fixups), true);
  fixups[0].offset = 0;
  const hit = cache.lookup(f.pc + DELTA, f.bytes, LIMIT, PAGES);
  assert.equal(dv(hit.cir).getBigUint64(48, true), f.pc + 0x2000n + DELTA);
  hit.fixups[0].offset = 0;
  assert.equal(cache.lookup(f.pc, f.bytes, LIMIT, PAGES).fixups[0].offset, 48);
  d.setBigUint64(48, (1n << 47n) - 1n, true);
  assert.equal(put([{offset:48,width:8}]), true);
  assert.equal(cache.lookup(f.pc + DELTA, f.bytes, LIMIT, PAGES), null);
});

test('owned copies, LRU eviction and clear', () => {
  const f = fixture('ret'), expected = new Uint8Array(f.cir);
  const original = new Uint8Array(f.bytes);
  const size = f.cir.length + f.bytes.length;
  const cache = createPortableCir({maxEntries:2, maxBytes:2 * size});
  assert.equal(remember(cache, f), true);
  f.bytes[0] ^= 1;
  f.cir[0] ^= 1;
  const hit = cache.lookup(f.pc, original, LIMIT, PAGES);
  assert.deepEqual(hit.cir, expected);
  hit.cir[0] ^= 1;
  assert.deepEqual(cache.lookup(f.pc, original, LIMIT, PAGES).cir, expected);
  const b = {...f, bytes:new Uint8Array(original), cir:expected};
  b.bytes[0] ^= 2;
  assert.equal(remember(cache, b), true);
  assert.ok(cache.lookup(f.pc, original, LIMIT, PAGES)); // Keep the first entry hot.
  const c = {...b, bytes:new Uint8Array(b.bytes)};
  c.bytes[0] ^= 4;
  assert.equal(remember(cache, c), true);
  assert.equal(cache.lookup(f.pc, b.bytes, LIMIT, PAGES), null);
  assert.ok(cache.lookup(f.pc, original, LIMIT, PAGES));
  assert.ok(cache.lookup(f.pc, c.bytes, LIMIT, PAGES));
  const before = cache.snapshot();
  assert.equal(before.entries, 2);
  assert.equal(before.bytes, 2 * size);
  assert.equal(before.evictions, 1);
  cache.clear();
  assert.equal(cache.snapshot().entries, 0);
  assert.equal(cache.snapshot().retainedBytes, 0);
  assert.equal(cache.snapshot().hits, before.hits);
  assert.equal(cache.lookup(f.pc, original, LIMIT, PAGES), null);
});

test('byte and bucket budgets reject or evict without retaining caller views', () => {
  const f = fixture('ret');
  const tiny = createPortableCir({maxBytes:f.cir.length + f.bytes.length - 1});
  assert.equal(remember(tiny, f), false);
  const cache = createPortableCir({maxEntries:32});
  for (let i = 0; i < 17; ++i) {
    const bytes = new Uint8Array(f.bytes);
    bytes[0] = i;
    assert.equal(remember(cache, {...f, bytes}), true);
  }
  assert.equal(cache.snapshot().entries, 16);
  assert.equal(cache.snapshot().bucketEvictions, 1);
  const oldest = new Uint8Array(f.bytes);
  oldest[0] = 0;
  assert.equal(cache.lookup(f.pc, oldest, LIMIT, PAGES), null);
  if (typeof SharedArrayBuffer !== 'undefined') {
    const shared = new Uint8Array(new SharedArrayBuffer(f.bytes.length));
    shared.set(f.bytes);
    assert.equal(remember(cache, {...f, bytes:shared}), false);
    assert.equal(cache.lookup(f.pc, shared, LIMIT, PAGES), null);
  }
});

test('rel32 target carries no mapping and must remain a user address after a move', () => {
  const f = fixture('jmp'), d = dv(f.cir), target = f.pc - 0x8000n;
  d.setBigUint64(24, target, true);
  dv(f.bytes).setInt32(13, Number(target - f.pc) - 17, true);
  assert.equal(remember(createPortableCir(), f), false);
  const memo = createPortableCir({allowRel32:true});
  assert.equal(remember(memo, f), true);
  memo.freeze();
  assert.equal(dv(memo.lookup(f.pc + DELTA, f.bytes, LIMIT, PAGES).cir).getBigUint64(24, true), target + DELTA);
  assert.equal(memo.lookup(4096n + (f.pc & 4095n), f.bytes, LIMIT, PAGES), null);
  d.setBigUint64(24, f.pc + (1n << 36n), true);
  assert.equal(remember(createPortableCir({allowRel32:true}), f), false);
});

test('content sets split same-offset libraries and still enforce the global entry cap',()=>{
  const f=fixture('ret');
  const cache=createPortableCir({contentSets:true,maxEntries:20});
  const code=i=>{ const bytes=new Uint8Array(f.bytes); bytes[0]=i; return bytes; };
  for(let i=0;i<21;++i) assert.ok(remember(cache,{...f,bytes:code(i)}));
  assert.equal(cache.snapshot().bucketEvictions,0);
  assert.equal(cache.snapshot().entries,20);
  assert.equal(cache.lookup(f.pc,code(0),LIMIT,PAGES),null);
  for(let i=1;i<=20;++i) assert.ok(cache.lookup(f.pc,code(i),LIMIT,PAGES));
});

/* Synthetic CIR3 records model the Pre-RA wire format. The compiler supplies
 * the proof separately; the target is always obtained from a live slot. */
function dynamicFixture(kind) {
  const pc = 0x555500008120n;
  const code = kind === 'call' ? [0xff, 0xd0] :
    kind === 'mem' ? [0xff, 0x67, 0x08] : [0xff, 0xe0];
  const consumed = code.length;
  const bytes = Uint8Array.from([...code, 0x90, 0x90, 0x90, 0x90, 0x90, 0x90]);
  // op, width, dst, src, src2, flags, immediate
  const copy = (dst, src) => [2, 8, dst, src, 0, 0, 0n];
  const records = kind === 'mem' ? [
    copy(16, 7), [3, 8, 17, 16, 0, 1, 8n], [12, 8, 18, 17, 0, 0, 0n]
  ] : kind === 'call' ? [
    copy(16, 0), [1, 8, 17, 0, 0, 1, pc + BigInt(consumed)],
    copy(18, 4), [4, 8, 19, 18, 0, 1, 8n],
    [13, 8, 0, 19, 17, 0, 0n], copy(4, 19)
  ] : [copy(16, 0)];
  const cir = new Uint8Array(40 + records.length * 16), d = dv(cir);
  d.setUint32(0, 0x33524943, true);
  d.setUint32(4, cir.length, true);
  d.setBigUint64(8, pc, true);
  d.setUint8(32, 5);
  d.setUint8(33, kind === 'mem' ? 18 : 16);
  d.setUint16(34, 1, true);
  d.setUint32(36, records.length, true);
  records.forEach(([op, width, dst, src, src2, mode, imm], i) => {
    const at = 40 + 16 * i;
    cir.set([op, width, dst, src, src2, mode], at);
    d.setBigUint64(at + 8, imm, true);
  });
  return {pc, bytes, cir, consumed, fixups:kind === 'call' ? [{offset:64, width:8}] : []};
}
function putDynamic(cache, f, mask = 1, fixups = f.fixups) {
  return cache.remember(f.pc, f.bytes, LIMIT, PAGES, f.cir, f.consumed, mask, fixups);
}

test('dynamic exits opt in and retain live targets across ASLR', () => {
  assert.throws(() => createPortableCir({dynamicExit:1}), RangeError);
  for (const kind of ['reg', 'mem', 'call']) {
    const f = dynamicFixture(kind), cache = createPortableCir({dynamicExit:true});
    assert.equal(putDynamic(createPortableCir(), f), false, kind);
    assert.equal(putDynamic(cache, f), true, kind);
    const same = cache.lookup(f.pc, f.bytes, LIMIT, PAGES);
    assert.deepEqual(same.cir, f.cir);
    const moved = cache.lookup(f.pc + DELTA, f.bytes, LIMIT, PAGES);
    assert.ok(moved, kind);
    const expected = new Uint8Array(f.cir), d = dv(expected);
    d.setBigUint64(8, f.pc + DELTA, true);
    if (kind === 'call') d.setBigUint64(64, f.pc + DELTA + BigInt(f.consumed), true);
    // In particular, do not rebase the slot selector, a register value, or
    // the checked load's address. Only the entry and proven return move.
    assert.deepEqual(moved.cir, expected, kind);
    assert.deepEqual(moved.fixups, f.fixups);
    const changed = new Uint8Array(f.bytes);
    changed[changed.length - 1] ^= 1;
    assert.equal(cache.lookup(f.pc + DELTA, changed, LIMIT, PAGES), null);
    assert.equal(cache.lookup(f.pc + DELTA, f.bytes, LIMIT - 1, PAGES), null);
  }
});

test('dynamic proof rejects invalid endpoints, slots and record dependencies', () => {
  const f = dynamicFixture('reg');
  for (const mask of [0, 2, 3, 5, 7, undefined]) {
    const cache = createPortableCir({dynamicExit:true});
    assert.equal(cache.remember(f.pc, f.bytes, LIMIT, PAGES, f.cir, f.consumed, mask, f.fixups), false);
  }
  for (const change of [
    d => d.setUint8(32, 6),                  // unknown terminator
    d => d.setUint8(33, 0),                  // not an exported temp
    d => d.setUint8(33, 64),                 // outside the slot array
    d => d.setUint8(33, 63),                 // undefined temp
    d => d.setBigUint64(16, f.pc + 2n, true),
    d => d.setBigUint64(24, f.pc + 2n, true),
    d => d.setUint8(41, 4),                  // target truncated
    d => d.setUint8(43, 63),                 // read before definition
    d => d.setUint8(44, 64),                 // invalid slot
    d => d.setUint8(45, 2),                  // unsupported flags mode
    d => d.setUint16(46, 1, true),
    d => d.setBigUint64(48, 1n, true),       // inactive immediate
  ]) {
    const cir = new Uint8Array(f.cir);
    change(dv(cir));
    assert.equal(putDynamic(createPortableCir({dynamicExit:true}), {...f, cir}), false);
  }
  const call = dynamicFixture('call');
  assert.equal(putDynamic(createPortableCir({dynamicExit:true}), call, 1, []), false);
  assert.equal(putDynamic(createPortableCir({dynamicExit:true}),
    {...call, consumed:call.consumed + 1}), false);
  const bad = new Uint8Array(call.cir);
  dv(bad).setUint8(33, 17);                 // a constant is not a live target
  assert.equal(putDynamic(createPortableCir({dynamicExit:true}), {...call, cir:bad}), false);
});

/* The fixup describes the address literal only. The loaded branch target is
 * never a literal, and a CALL has a separate next-PC literal for its push. */
function ripFixture(call, disp, form) {
  const pc = 0x555500008120n, consumed = 6;
  const encoded = new Uint8Array(4);
  dv(encoded).setInt32(0, disp, true);
  const bytes = Uint8Array.from([0xff, call ? 0x15 : 0x25, ...encoded,
    0x90, 0x90, 0x90, 0x90, 0x90, 0x90]);
  const copy = (dst, src) => [2, 8, dst, src, 0, 0, 0n];
  const signed = BigInt.asUintN(64, BigInt(disp));
  const records = [[1, 8, 16, 0, 0, 1,
    pc + BigInt(consumed) + (form === 'literal' ? BigInt(disp) : 0n)]];
  const fixups = [{offset:48, width:8}];
  let loadIndex;
  if (form === 'literal') {
    records.push(copy(17, 16), [12, 8, 18, 17, 0, 0, 0n]);
  } else if (form === 'add') {
    records.push([3, 8, 17, 16, 0, 1, signed], [12, 8, 18, 17, 0, 0, 0n]);
  } else {
    records.push([12, 8, 18, 16, 0, 1, signed]);
  }
  loadIndex = records.length - 1;
  if (call) {
    fixups.push({offset:48 + records.length * 16, width:8});
    records.push([1, 8, 20, 0, 0, 1, pc + BigInt(consumed)], copy(21, 4),
      [4, 8, 22, 21, 0, 1, 8n], [13, 8, 0, 22, 20, 0, 0n], copy(4, 22));
  }
  records.push(copy(23, 18));
  const cir = new Uint8Array(40 + records.length * 16), d = dv(cir);
  d.setUint32(0, 0x33524943, true);
  d.setUint32(4, cir.length, true);
  d.setBigUint64(8, pc, true);
  d.setUint8(32, 5);
  d.setUint8(33, 23);
  d.setUint16(34, 1, true);
  d.setUint32(36, records.length, true);
  records.forEach(([op, width, dst, src, src2, mode, imm], i) => {
    const at = 40 + i * 16;
    cir.set([op, width, dst, src, src2, mode], at);
    d.setBigUint64(at + 8, imm, true);
  });
  return {pc, bytes, cir, consumed, fixups, loadIndex};
}

test('RIP-relative dynamic targets rebase only the proven address and CALL return', () => {
  for (const call of [false, true]) for (const form of ['literal', 'add', 'load']) {
    for (const disp of [-0x1234, 0x1234, 0]) {
      const f = ripFixture(call, disp, form);
      assert.equal(putDynamic(createPortableCir(), f), false);
      const cache = createPortableCir({dynamicExit:true});
      assert.equal(putDynamic(cache, f), true, `${call}/${form}/${disp}`);
      assert.deepEqual(cache.lookup(f.pc, f.bytes, LIMIT, PAGES).cir, f.cir);
      const moved = cache.lookup(f.pc + DELTA, f.bytes, LIMIT, PAGES);
      assert.ok(moved);
      const expected = new Uint8Array(f.cir), d = dv(expected);
      d.setBigUint64(8, f.pc + DELTA, true);
      for (const {offset} of f.fixups)
        d.setBigUint64(offset, d.getBigUint64(offset, true) + DELTA, true);
      assert.deepEqual(moved.cir, expected);
      assert.deepEqual(moved.fixups, f.fixups);
      const changed = new Uint8Array(f.bytes);
      changed[changed.length - 1] ^= 1;
      assert.equal(cache.lookup(f.pc + DELTA, changed, LIMIT, PAGES), null);
      assert.equal(cache.lookup(f.pc + DELTA, f.bytes, LIMIT - 1, PAGES), null);
    }
  }
});

test('RIP-relative dynamic proof rejects missing provenance and unsafe operations', () => {
  const f = ripFixture(true, -0x1234, 'add');
  const reject = (cir = f.cir, fixups = f.fixups, consumed = f.consumed) =>
    assert.equal(putDynamic(createPortableCir({dynamicExit:true}),
      {...f, cir, consumed}, 1, fixups), false);
  reject(f.cir, []);                        // no address or return proof
  reject(f.cir, f.fixups.slice(0, 1));      // return is independently required
  reject(f.cir, f.fixups.slice(1));         // address cannot be inferred
  reject(f.cir, [...f.fixups].reverse());   // descriptors must be ordered
  reject(f.cir, [f.fixups[0], f.fixups[0]]);
  reject(f.cir, [{offset:80, width:8}, f.fixups[1]]); // load is not a literal
  for (const change of [
    d => d.setBigUint64(64, 0x80000000n, true), // ADD is not signed disp32
    d => d.setUint8(75, 63),                  // undefined load base
    d => d.setUint8(74, 64),                  // invalid destination slot
    d => d.setUint8(77, 2),                   // invalid load mode
    d => d.setUint8(78, 1),                   // reserved bits
    d => d.setUint8(41, 4),                   // truncated address literal
    d => d.setUint8(33, 16),                  // address is not loaded target
    d => d.setUint8(33, 20),                  // return literal is not target
    d => d.setUint16(34, 2, true),            // not one guest instruction
    d => d.setBigUint64(f.fixups[1].offset, f.pc + 7n, true),
    d => d.setBigUint64(48 + 5 * 16, 7n, true), // wrong stack decrement
  ]) {
    const cir = new Uint8Array(f.cir);
    change(dv(cir));
    reject(cir);
  }
  // Move the push store ahead of the checked load: fault order changes.
  const cir = new Uint8Array(f.cir), load = 40 + f.loadIndex * 16;
  const store = 40 + 6 * 16;
  const oldLoad = cir.slice(load, load + 16);
  cir.copyWithin(load, store, store + 16);
  cir.set(oldLoad, store);
  reject(cir);

  const jump = ripFixture(false, 8, 'literal');
  const bad = new Uint8Array(jump.cir), d = dv(bad);
  d.setUint8(58, 1);  // write a guest register before the load
  d.setUint8(75, 1);  // use that register as the load base
  assert.equal(putDynamic(createPortableCir({dynamicExit:true}), {...jump, cir:bad}), false);
});

test('relocation bounds reject a candidate before materializing and preserve older matches', () => {
  for (const pageWindows of [false, true]) for (const forward of [false, true]) {
    const f = fixture('ret'), input = new Uint8Array(f.bytes);
    const d = dv(f.cir), otherPC = f.pc + DELTA;
    // Two independently proved Const64 fields exercise both extrema.
    f.cir.set([1, 8, 16, 0, 0, 1, 0, 0], 40);
    f.cir.set([1, 8, 17, 0, 0, 1, 0, 0], 56);
    d.setBigUint64(48, f.pc + 0x2000n, true);
    d.setBigUint64(64, f.pc + 0x3000n, true);
    const other = new Uint8Array(f.cir), od = dv(other);
    od.setBigUint64(8, otherPC, true);
    // The newest candidate lands exactly on an excluded user-PC boundary.
    od.setBigUint64(forward ? 64 : 48, forward ? (1n << 47n) - DELTA : 2n * DELTA, true);
    const fixups = [{offset:48, width:8}, {offset:64, width:8}];
    const cache = createPortableCir({pageWindows});
    assert.equal(cache.remember(f.pc, f.bytes, LIMIT, PAGES, f.cir, f.consumed, 1, fixups), true);
    assert.equal(cache.remember(otherPC, f.bytes, LIMIT, PAGES, other, f.consumed, 1, fixups), true);
    f.bytes[0] ^= 1; f.cir[0] ^= 1; other[0] ^= 1; fixups[0].offset = 0;
    const target = forward ? otherPC + DELTA : f.pc - DELTA;
    const hit = cache.lookup(target, input, LIMIT, PAGES), delta = target - f.pc;
    assert.equal(hit.sourcePC, f.pc);
    assert.deepEqual(hit.fixups, [{offset:48, width:8}, {offset:64, width:8}]);
    assert.equal(dv(hit.cir).getBigUint64(48, true), f.pc + 0x2000n + delta);
    assert.equal(dv(hit.cir).getBigUint64(64, true), f.pc + 0x3000n + delta);
    hit.cir[48] ^= 1; hit.fixups[0].offset = 0;
    const again = cache.lookup(target, input, LIMIT, PAGES);
    assert.equal(dv(again.cir).getBigUint64(48, true), f.pc + 0x2000n + delta);
    assert.equal(again.fixups[0].offset, 48);
    assert.equal(cache.snapshot().entries, 2);
    assert.equal(cache.snapshot().evictions, 0);
  }
});
