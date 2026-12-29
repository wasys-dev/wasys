// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createFixedPcMemo} from './h3-fixed-pc.mjs';

function block(n=7) {
  return Uint8Array.from([
    0,97,115,109,1,0,0,0,
    1,5,1,0x60,0,1,0x7f,
    3,2,1,0,
    7,7,1,3,114,117,110,0,0,
    10,6,1,4,0,0x41,n,0x0b,
  ]);
}
const result=(n=7,decoded=2)=>({block:block(n),telemetry:{decoded}});
const code=n=>{const b=new Uint8Array(16); b[9]=n; return b;};

test('exact PC and full input; returned bytes and decoded count are private',()=>{
  const memo=createFixedPcMemo(), pc=0x12345n, source=code(1), r=result();
  assert.equal(WebAssembly.validate(r.block),true);
  const tagged=new Uint8Array(r.block.length+19);
  tagged.set(r.block);
  tagged.set([0,17,8,119,97,102,101,120,46,112,99],r.block.length);
  new DataView(tagged.buffer).setBigUint64(r.block.length+11,pc,true);
  assert.equal(WebAssembly.validate(tagged),true);
  r.block=tagged;
  const original=tagged.slice();
  assert.equal(memo.remember('jit',pc,source,8,16,r,2),true);
  source[9]=2; r.block[0]=1; r.telemetry.decoded=5;
  assert.equal(memo.lookup('jit',pc,source,8,16),null);
  assert.equal(memo.lookup('jit',pc+4096n,code(1),8,16),null);
  assert.equal(memo.lookup('jit',pc,code(1),7,16),null);
  assert.equal(memo.lookup('jit',pc,code(1),8,17),null);
  assert.equal(memo.lookup('decline',pc,code(1),8,16),null);
  const hit=memo.lookup('jit',pc,code(1),8,16);
  assert.equal(hit.consumed,2);
  assert.deepEqual(hit.result.block,original); // no trailer patch
  assert.deepEqual(hit.result.telemetry,{decoded:2});
  hit.result.block[0]=3; hit.result.telemetry.decoded=1;
  assert.deepEqual(memo.lookup('jit',pc,code(1),8,16).result,{block:original,telemetry:{decoded:2}});
  memo.release(); memo.release();
  assert.deepEqual([memo.snapshot().entries,memo.snapshot().bytes,memo.snapshot().released],[0,0,true]);
  assert.equal(memo.remember('jit',pc,code(1),8,16,result(),2),false);
});

test('conflicting results poison only the exact request',()=>{
  const memo=createFixedPcMemo(), pc=0x12345n;
  // These sources share the bucket hint but differ after the consumed bytes.
  for (const i of [1,2]) assert.equal(memo.remember('jit',pc,code(i),8,16,result(),2),true);
  assert.equal(memo.remember('jit',pc,code(1),8,16,result(),2),true);
  assert.equal(memo.snapshot().stored,2);
  assert.equal(memo.remember('jit',pc,code(1),8,16,result(8),2),false);
  assert.equal(memo.lookup('jit',pc,code(1),8,16),null);
  assert.equal(memo.remember('jit',pc,code(1),8,16,result(),2),false);
  assert.ok(memo.lookup('jit',pc,code(2),8,16));
  assert.equal(memo.remember('jit',pc,code(2),8,16,result(7,3),2),false);
  assert.equal(memo.snapshot().conflicts,2);
  memo.release();
});

test('rejects incomplete and non single page requests',()=>{
  const memo=createFixedPcMemo(), pc=0x12345n, bytes=code(1);
  assert.equal(memo.remember('decline',pc,bytes,8,16,result(),2),false);
  assert.equal(memo.remember('jit',0xfffn,bytes,8,16,result(),2),false);
  assert.equal(memo.remember('jit',pc,bytes,8,16,result(),0),false);
  assert.equal(memo.remember('jit',pc,bytes,8,16,result(),17),false);
  assert.equal(memo.remember('jit',pc,bytes,0,16,result(),2),false);
  assert.equal(memo.remember('jit',pc,bytes,8,0,result(),2),false);
  for (const extra of [{needPage:1},{needBranchPage:2n},{branchPage:true},
      {coldIR:Uint8Array.of(1)},{coldDeclined:true},{decline:undefined}])
    assert.equal(memo.remember('jit',pc,bytes,8,16,{...result(),...extra},2),false);
  assert.equal(memo.remember('jit',pc,bytes,8,16,{block:block()},2),false);
  assert.equal(memo.remember('jit',pc,bytes,8,16,result(7,0),2),false);
  assert.equal(memo.remember('jit',pc,bytes,8,16,{...result(),telemetry:{decoded:2,ops:1}},2),false);
  assert.equal(memo.remember('jit',pc,bytes,8,16,{...result(),block:Uint8Array.of(1)},2),false);
  if (typeof SharedArrayBuffer!=='undefined')
    assert.equal(memo.remember('jit',pc,new Uint8Array(new SharedArrayBuffer(4)),8,16,result(),2),false);
  assert.equal(memo.snapshot().entries,0);
  memo.release();
});

test('entry and payload budgets bound retention and evict old keys',()=>{
  assert.throws(()=>createFixedPcMemo({maxBytes:-1}),RangeError);
  const pc=0x12345n, size=code(1).length+block().length;
  const memo=createFixedPcMemo({maxEntries:2,maxBytes:2*size});
  for (const i of [1,2]) assert.equal(memo.remember('jit',pc,code(i),8,16,result(),2),true);
  assert.ok(memo.lookup('jit',pc,code(1),8,16));
  assert.equal(memo.remember('jit',pc,code(3),8,16,result(),2),true);
  assert.equal(memo.lookup('jit',pc,code(2),8,16),null);
  assert.deepEqual([memo.snapshot().entries,memo.snapshot().bytes,memo.snapshot().evictions],[2,2*size,1]);
  memo.release();
  const tiny=createFixedPcMemo({maxBytes:size-1});
  assert.equal(tiny.remember('jit',pc,code(1),8,16,result(),2),false);
  tiny.release();
});
