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

test('mask zero is opt-in and never relocates or accepts a changed request', () => {
  const f = fixture('ret');
  const put = (cache, fixups=[]) => cache.remember(f.pc, f.bytes, LIMIT, PAGES,
    f.cir, f.consumed, 0, fixups);
  assert.equal(put(createPortableCir()), false);
  const cache = createPortableCir({exactOnly:true, allowRel32:true});
  assert.equal(put(cache, [{offset:48,width:8}]), false);
  assert.equal(put(cache), true);
  const hit = cache.lookup(f.pc, f.bytes, LIMIT, PAGES);
  assert.equal(hit.exactOnly, true);
  assert.equal(hit.mask, 0);
  assert.equal(hit.sourcePC, f.pc);
  assert.deepEqual(hit.cir, f.cir);
  assert.equal(cache.lookup(f.pc + DELTA, f.bytes, LIMIT, PAGES), null);
  assert.equal(cache.lookup(f.pc, f.bytes, LIMIT - 1, PAGES), null);
  assert.equal(cache.lookup(f.pc, f.bytes, LIMIT, PAGES + 1), null);
  assert.equal(cache.lookup(f.pc, f.bytes.subarray(0, -1), LIMIT, PAGES), null);
  const changed = new Uint8Array(f.bytes);
  changed[changed.length - 1] ^= 1; // Even the undecoded tail is part of the key.
  assert.equal(cache.lookup(f.pc, changed, LIMIT, PAGES), null);
  assert.equal(cache.lookupRecord(f.pc, f.bytes, LIMIT, PAGES).exactOnly, true);
  assert.equal(cache.snapshot().exact.hits, 1);
  assert.equal(cache.snapshot().exact.recordHits, 1);
  cache.freeze();
  assert.equal(cache.lookupRecord(f.pc, f.bytes, LIMIT, PAGES), null);
  assert.equal(put(cache), false);
  assert.ok(cache.lookup(f.pc, f.bytes, LIMIT, PAGES));
});

test('exact pool owns its bytes and has independent eviction and disposal', () => {
  const f = fixture('ret'), code = new Uint8Array(f.bytes), cir = new Uint8Array(f.cir);
  const cache = createPortableCir({exactOnly:true, maxEntries:1, maxBytes:4096,
    exactMaxEntries:2, exactMaxBytes:2 * (code.length + cir.length)});
  const put = (pc, bytes, data) => cache.remember(pc, bytes, LIMIT, PAGES, data, f.consumed, 0);
  const at = pc => { const data = new Uint8Array(cir); dv(data).setBigUint64(8, pc, true); return data; };
  const b = f.pc + DELTA, c = b + DELTA;
  assert.equal(put(f.pc, f.bytes, f.cir), true);
  f.bytes[0] ^= 1; f.cir[0] ^= 1;
  const hit = cache.lookup(f.pc, code, LIMIT, PAGES);
  assert.deepEqual(hit.cir, cir);
  hit.cir[0] ^= 1;
  assert.deepEqual(cache.lookup(f.pc, code, LIMIT, PAGES).cir, cir);
  assert.equal(put(b, code, at(b)), true);
  // Portable entries can churn without consuming the exact pool's budget.
  assert.equal(cache.remember(f.pc, code, LIMIT, PAGES, cir, f.consumed, 1), true);
  assert.equal(cache.remember(b, code, LIMIT, PAGES, at(b), f.consumed, 1), true);
  assert.ok(cache.lookup(f.pc, code, LIMIT, PAGES).exactOnly);
  assert.equal(put(c, code, at(c)), true); // b is the oldest exact entry.
  assert.equal(cache.lookup(b, code, LIMIT, PAGES).exactOnly, undefined);
  assert.ok(cache.lookup(c, code, LIMIT, PAGES).exactOnly);
  const before = cache.snapshot().exact;
  assert.equal(before.entries, 2);
  assert.equal(before.bytes, 2 * (code.length + cir.length));
  assert.equal(before.evictions, 1);
  cache.clear();
  const after = cache.snapshot().exact;
  assert.equal(after.entries, 0);
  assert.equal(after.bytes, 0);
  assert.equal(after.disposals, before.disposals + 2);
  assert.equal(after.admissions, before.admissions);
});

test('exact pool rejects malformed headers, invalid budgets and shared views', () => {
  const f = fixture('ret');
  const cache = createPortableCir({exactOnly:true});
  const put = cir => cache.remember(f.pc, f.bytes, LIMIT, PAGES, cir, f.consumed, 0);
  for (const mutate of [
    d => d.setUint32(0, 0, true), d => d.setUint32(4, 40, true),
    d => d.setBigUint64(8, f.pc + 1n, true), d => d.setUint32(36, 0xffffffff, true),
  ]) {
    const data = new Uint8Array(f.cir); mutate(dv(data));
    assert.equal(put(data), false);
  }
  assert.equal(createPortableCir({exactOnly:true, exactMaxBytes:1})
    .remember(f.pc, f.bytes, LIMIT, PAGES, f.cir, f.consumed, 0), false);
  assert.throws(() => createPortableCir({exactOnly:true, exactMaxBytes:8 * 1024 * 1024 + 1}), RangeError);
  assert.throws(() => createPortableCir({exactOnly:true, exactMaxEntries:8193}), RangeError);
  if (typeof SharedArrayBuffer !== 'undefined') {
    const shared = new Uint8Array(new SharedArrayBuffer(f.bytes.length)); shared.set(f.bytes);
    assert.equal(cache.remember(f.pc, shared, LIMIT, PAGES, f.cir, f.consumed, 0), false);
    assert.equal(cache.lookup(f.pc, shared, LIMIT, PAGES), null);
  }
  assert.equal(cache.snapshot().exact.entries, 0);
});
