// SPDX-License-Identifier: MIT
// CI fragment: place beside h3-portable.mjs, then use node --test.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createPortableCir} from './h3-portable.mjs';

const BASE=0x12345000n, DELTA=0x200000n, LIMIT=32, PAGES=512;
function cir(pc, body=false) {
  const out=new Uint8Array(body ? 56 : 40);
  const d=new DataView(out.buffer);
  d.setUint32(0,0x33524943,true);
  d.setUint32(4,out.length,true);
  d.setBigUint64(8,pc,true);
  d.setUint8(32,4);
  d.setUint16(34,1,true);
  d.setUint32(36,body ? 1 : 0,true);
  if (body) {
    out[40]=1; out[41]=8; out[45]=1;
    d.setBigUint64(48,pc+0x2000n,true);
  }
  return out;
}
function put(memo, pc, bytes, body=false) {
  return memo.remember(pc,bytes,LIMIT,PAGES,cir(pc,body),1,1,body ? [{offset:48,width:8}] : []);
}

test('overlapping windows share only observed bytes and preserve changed versions',()=>{
  const memo=createPortableCir({pageWindows:true,maxBytes:16384});
  const backing=Uint8Array.from({length:65},(_,i)=>i);
  const a=backing.subarray(1,31), b=backing.subarray(11,41), c=backing.subarray(21,51);
  const original=a.slice();
  assert.equal(put(memo,BASE+100n,a),true);
  assert.equal(put(memo,BASE+110n,b),true);
  assert.equal(put(memo,BASE+120n,c),true);
  let s=memo.snapshot();
  assert.equal(s.pageCount,1);
  assert.equal(s.pageRefs,3);
  assert.equal(s.pageFilledBytes,50);
  assert.equal(s.storageBytes,4096+3*40);
  assert.equal(s.bytes,s.storageBytes);
  const changed=b.slice();
  changed[5]^=0x80;
  assert.equal(put(memo,BASE+110n,changed),true);
  s=memo.snapshot();
  assert.equal(s.pageCount,2);
  assert.equal(s.pageRefs,4);
  assert.equal(s.pageFilledBytes,80);
  assert.ok(s.pageConflicts>0);
  backing.fill(0);
  assert.ok(memo.lookup(BASE+100n,original,LIMIT,PAGES));
  assert.ok(memo.lookup(BASE+110n,changed,LIMIT,PAGES));
  assert.equal(memo.lookup(BASE+100n,a,LIMIT,PAGES),null);
  memo.clear();
  assert.equal(memo.snapshot().storageBytes,0);
  assert.equal(memo.snapshot().pageCount,0);
  assert.equal(memo.snapshot().pagesCreated,memo.snapshot().pagesReleased);
});

test('unaligned window preserves full input, fixups, relocation and freeze',()=>{
  const memo=createPortableCir({pageWindows:true,maxBytes:8192});
  const backing=Uint8Array.of(255,1,2,3,4,5,6,7,8,9,254);
  const bytes=backing.subarray(1,10), pc=BASE+101n;
  const input=bytes.slice(), block=cir(pc,true), fixups=[{offset:48,width:8}];
  assert.equal(memo.remember(pc,bytes,LIMIT,PAGES,block,1,1,fixups),true);
  fixups[0].offset=0; block[0]=0; backing[9]=77;
  memo.freeze();
  const hit=memo.lookup(pc+DELTA,input,LIMIT,PAGES);
  assert.ok(hit);
  const d=new DataView(hit.cir.buffer,hit.cir.byteOffset,hit.cir.byteLength);
  assert.equal(d.getBigUint64(8,true),pc+DELTA);
  assert.equal(d.getBigUint64(48,true),pc+0x2000n+DELTA);
  assert.deepEqual(hit.fixups,[{offset:48,width:8}]);
  assert.equal(memo.lookup(pc,bytes,LIMIT,PAGES),null);
  assert.equal(memo.lookup(pc,input.subarray(0,8),LIMIT,PAGES),null);
  assert.equal(memo.lookup(pc,input,LIMIT-1,PAGES),null);
  assert.equal(put(memo,pc,input),false);
  assert.equal(memo.snapshot().frozen,true);
  memo.clear();
  assert.equal(memo.snapshot().frozen,false);
  assert.equal(memo.lookup(pc,input,LIMIT,PAGES),null);
});

test('last-reference eviction releases complete pages under the real byte cap',()=>{
  const memo=createPortableCir({pageWindows:true,maxBytes:4096+80,maxEntries:2});
  const bytes=Uint8Array.of(1,2,3,4,5);
  assert.equal(put(memo,BASE+100n,bytes),true);
  assert.equal(put(memo,BASE+102n,bytes),true); // Distinct overlap conflicts.
  // The incompatible overlap requires another page; eviction keeps the cap.
  let s=memo.snapshot();
  assert.ok(s.storageBytes<=4096+80);
  assert.equal(s.pageRefs,s.entries);
  assert.equal(s.pageCount,1);
  assert.equal(put(memo,BASE+4096n+100n,bytes),true);
  s=memo.snapshot();
  assert.ok(s.storageBytes<=4096+80);
  assert.ok(s.pagesReleased>0);
  memo.clear();
  s=memo.snapshot();
  assert.equal(s.pageRefs,0);
  assert.equal(s.pageFilledBytes,0);
  assert.equal(s.storageBytes,0);
});

test('short views at the page edge never include adjacent backing bytes',()=>{
  const memo=createPortableCir({pageWindows:true,maxBytes:8192});
  const backing=Uint8Array.of(99,1,2,3,88), bytes=backing.subarray(1,4);
  const pc=BASE+4093n;
  assert.equal(put(memo,pc,bytes),true);
  backing[0]=0; backing[4]=0;
  assert.ok(memo.lookup(pc,bytes,LIMIT,PAGES));
  assert.equal(memo.lookup(pc,Uint8Array.of(1,2,4),LIMIT,PAGES),null);
  assert.equal(memo.lookup(pc,Uint8Array.of(1,2,3,4),LIMIT,PAGES),null);
  assert.equal(memo.snapshot().pageFilledBytes,3);
});

test('unaligned word comparisons cover every byte up to a page boundary',()=>{
  for (const size of [31,32,33,48,63,65]) {
    const pc=BASE+4096n-BigInt(size), memo=createPortableCir({pageWindows:true});
    const bytes=Uint8Array.from({length:size+5},(_,i)=>i).subarray(3,3+size);
    assert.equal(put(memo,pc,bytes),true);
    for (let i=0;i<size;++i) {
      bytes[i]^=0x80;
      assert.equal(memo.lookup(pc+DELTA,bytes,LIMIT,PAGES),null);
      bytes[i]^=0x80;
    }
    assert.ok(memo.lookup(pc+DELTA,bytes,LIMIT,PAGES));
  }
});
