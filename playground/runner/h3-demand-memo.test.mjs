// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createDemandMemo,isDemandRequest} from './h3-demand-memo.mjs';

test('only an exact first-instruction demand is reusable',()=>{
  const memo=createDemandMemo(), pc=0x10ffdn, bytes=Uint8Array.of(0x48,0x8b,0x04);
  const mode='verify:idle', result={needPage:pc+3n};
  assert.equal(isDemandRequest(pc,bytes,64,16),true);
  assert.equal(memo.remember('cold',mode,pc,bytes,64,16,result,false),false);
  for (const bad of [{needPage:pc+2n},{needPage:pc+3n,block:new Uint8Array(1)},
      {needBranchPage:pc+3n},null])
    assert.equal(memo.remember('cold',mode,pc,bytes,64,16,bad,true),false);
  assert.equal(memo.remember('cold',mode,pc,bytes,64,16,result,true),true);
  bytes[2]^=1;
  const original=Uint8Array.of(0x48,0x8b,0x04), moved=0x20ffdn;
  assert.equal(memo.lookup('cold',mode,moved,original,64,16),true);
  assert.equal(memo.lookup('cold',mode,pc,bytes,64,16),false);
  assert.equal(memo.lookup('jit',mode,pc,original,64,16),false);
  assert.equal(memo.lookup('cold','record:idle',pc,original,64,16),false);
  assert.equal(memo.lookup('cold',mode,pc,original,32,16),false);
  assert.equal(memo.lookup('cold',mode,pc,original,64,17),false);
  assert.equal(memo.lookup('cold',mode,pc-1n,original,64,16),false);
  assert.equal(memo.lookup('cold',mode,pc,original.subarray(0,2),64,16),false);
  assert.throws(()=>memo.verify(moved,original,result,true),/disagrees/);
  assert.throws(()=>memo.verify(moved,original,{needPage:moved+3n},false),/disagrees/);
  memo.verify(moved,original,{needPage:moved+3n},true);
  memo.replay('cold');
  assert.equal(memo.snapshot().verified,1);
  assert.equal(memo.snapshot().coldReplayed,1);
  memo.clear();
  assert.equal(memo.snapshot().entries,0);
  assert.equal(memo.snapshot().bytes,0);
  assert.equal(memo.snapshot().released,true);
  assert.equal(memo.lookup('cold',mode,pc,original,64,16),false);
});

test('reject non-tail, noncanonical and oversized inputs',()=>{
  assert.equal(isDemandRequest(0n,Uint8Array.of(1),1,1),false);
  assert.equal(isDemandRequest((1n<<47n)-1n,Uint8Array.of(1),1,1),false);
  assert.equal(isDemandRequest(0x1000n,new Uint8Array(14),1,1),false);
  assert.equal(isDemandRequest(0x1ff0n,new Uint8Array(16),1,1),false);
  assert.equal(isDemandRequest(0x1fffn,Uint8Array.of(1),0,1),false);
  assert.equal(isDemandRequest(0x1fffn,Uint8Array.of(1),1,0),false);
});

test('the demand pool evicts within its entry and byte budgets',()=>{
  const memo=createDemandMemo(), pc=0x10ffen;
  for (let i=0;i<=256;++i) {
    const code=Uint8Array.of(i&255,i>>>8);
    assert.equal(memo.remember('jit','idle',pc,code,1,1,{needPage:pc+2n},true),true);
  }
  const s=memo.snapshot();
  assert.equal(s.entries,256);
  assert.ok(s.bytes<=s.maxBytes);
  assert.equal(s.evictions,1);
  assert.equal(memo.lookup('jit','idle',pc,Uint8Array.of(0,0),1,1),false);
  assert.equal(memo.lookup('jit','idle',pc,Uint8Array.of(0,1),1,1),true);
});
