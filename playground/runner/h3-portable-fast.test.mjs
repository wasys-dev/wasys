// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createPortableCir} from './h3-portable.mjs';

const PC=0x12345n, MOVED=PC+0x100000n;
function cir(pc,bodyFixup=false) {
  const b=new Uint8Array(56), d=new DataView(b.buffer);
  d.setUint32(0,0x33524943,true);
  d.setUint32(4,b.length,true);
  d.setBigUint64(8,pc,true);
  b[32]=4;
  d.setUint16(34,1,true);
  d.setUint32(36,1,true);
  if (bodyFixup) {
    b[40]=1; b[41]=8; b[45]=1;
    d.setBigUint64(48,pc+0x100n,true);
  }
  return b;
}
test('unaligned views compare all bytes and own both payloads',()=>{
  const c=createPortableCir();
  const backing=Uint8Array.of(99,1,2,3,4,5,6,7,8,9,10,11,12,13,99);
  const bytes=backing.subarray(1,14), original=new Uint8Array(bytes), ir=cir(PC);
  assert.equal(c.remember(PC,bytes,32,512,ir,1,1),true);
  backing[13]^=1; ir[0]^=1;
  assert.equal(c.lookup(MOVED,bytes,32,512),null); // Same prefix, changed tail.
  const hit=c.lookup(MOVED,original,32,512);
  assert.equal(hit.sourcePC,PC);
  assert.equal(new DataView(hit.cir.buffer).getBigUint64(8,true),MOVED);
  hit.cir[0]^=1;
  assert.deepEqual(c.lookup(PC,original,32,512).cir,cir(PC));
  assert.equal(c.lookup(PC+1n,original,32,512),null);
  assert.equal(c.lookup(PC,original.subarray(0,12),32,512),null);
  assert.equal(c.lookup(PC,original,31,512),null);
  assert.equal(c.lookup(PC,original,32,513),null);
});
test('packed body fixups remain owned and relocate at the same page offset',()=>{
  const c=createPortableCir(), bytes=Uint8Array.of(1,2,3), ir=cir(PC,true);
  const fixups=[{offset:48,width:8}];
  assert.equal(c.remember(PC,bytes,32,512,ir,1,1,fixups),true);
  fixups[0].offset=0; ir[48]^=1;
  const hit=c.lookup(MOVED,bytes,32,512);
  assert.deepEqual(hit.fixups,[{offset:48,width:8}]);
  assert.equal(new DataView(hit.cir.buffer).getBigUint64(48,true),MOVED+0x100n);
  hit.fixups[0].offset=0;
  assert.deepEqual(c.lookup(PC,bytes,32,512).fixups,[{offset:48,width:8}]);
});
test('freeze rejects writes without eviction and clear reopens the cache',()=>{
  const c=createPortableCir({maxEntries:2}), a=Uint8Array.of(1), b=Uint8Array.of(2), d=Uint8Array.of(3);
  assert.equal(c.remember(PC,a,32,512,cir(PC),1,1),true);
  assert.equal(c.remember(PC,b,32,512,cir(PC),1,1),true);
  c.freeze(); c.freeze();
  assert.ok(c.lookup(MOVED,a,32,512));
  assert.ok(c.lookup(MOVED,b,32,512));
  assert.equal(c.remember(PC,d,32,512,cir(PC),1,1),false);
  const frozen=c.snapshot();
  assert.equal(frozen.frozen,true);
  assert.equal(frozen.freezes,1);
  assert.equal(frozen.frozenRejects,1);
  assert.equal(frozen.evictions,0);
  assert.equal(frozen.entries,2);
  c.clear();
  assert.equal(c.snapshot().frozen,false);
  assert.equal(c.snapshot().storageBytes,0);
  assert.equal(c.remember(PC,d,32,512,cir(PC),1,1),true);
});
