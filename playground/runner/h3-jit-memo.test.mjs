// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createJitMemo} from './h3-jit-memo.mjs';

// A module-shaped fixture. No guest code is executed.
function block(pc,extra=false) {
  const b=new Uint8Array(8+(extra?3:0)+19);
  b.set([0,97,115,109,1,0,0,0]);
  if (extra) b.set([0,1,0],8); // Another custom section with an empty name.
  const p=extra?11:8;
  b.set([0,17,8,119,97,102,101,120,46,112,99],p);
  new DataView(b.buffer).setBigUint64(p+11,BigInt.asUintN(64,pc),true);
  return b;
}
const result=(pc,extra=false)=>({block:block(pc,extra),telemetry:{decoded:2,ops:7,markers:[0,2]}});

test('copies input, patches only the final PC field, and copies diagnostics',()=>{
  const memo=createJitMemo(), a=0x12345n, b=0x22345n;
  const code=Uint8Array.of(0x90,0x90,0xc3,0xcc), compiled=result(a);
  assert.equal(memo.remember(a,code,8,16,compiled,3),true);
  code[3]=0;
  compiled.block[0]=1; compiled.telemetry.markers[0]=99;
  const original=Uint8Array.of(0x90,0x90,0xc3,0xcc);
  const hit=memo.lookup(b,original,8,16);
  assert.equal(hit.moved,true);
  assert.equal(hit.consumed,3);
  assert.deepEqual(hit.result.block,block(b));
  assert.deepEqual(hit.result.telemetry.markers,[0,2]);
  hit.result.block[0]=2; hit.result.telemetry.markers[0]=88;
  const again=memo.lookup(a,original,8,16);
  assert.equal(again.moved,false);
  assert.deepEqual(again.result.block,block(a));
  assert.deepEqual(again.result.telemetry.markers,[0,2]);
  assert.equal(memo.snapshot().moved,1);
  memo.clear();
  assert.equal(memo.snapshot().entries,0);
  assert.equal(memo.snapshot().bytes,0);
  assert.equal(memo.lookup(a,original,8,16),null);
});

test('requires complete bytes, size, offset, limit, pages and real section boundary',()=>{
  const memo=createJitMemo(), pc=0x12345n, code=Uint8Array.of(1,2,3,4);
  assert.equal(memo.remember(pc,code,8,16,result(pc),2),true);
  assert.equal(memo.lookup(pc,Uint8Array.of(1,2,3,5),8,16),null); // Tail after consumed.
  assert.equal(memo.lookup(pc,code.subarray(0,3),8,16),null);
  assert.equal(memo.lookup(pc+1n,code,8,16),null);
  assert.equal(memo.lookup(pc,code,7,16),null);
  assert.equal(memo.lookup(pc,code,8,17),null);
  const fake=block(pc);
  fake[8]=10; fake[9]=19; // Marker bytes are no longer a custom section.
  assert.equal(memo.remember(pc,code,8,16,{...result(pc),block:fake},2),false);
  assert.equal(memo.remember(pc,code,8,16,result(pc+1n),2),false);
  assert.equal(memo.remember(0xfffn,code,8,16,result(0xfffn),2),false);
});

test('conflicting code bodies poison the exact input until eviction or clear',()=>{
  const memo=createJitMemo(), a=0x12345n, b=0x22345n, code=Uint8Array.of(1,2,3);
  assert.equal(memo.remember(a,code,8,16,result(a),2),true);
  assert.equal(memo.remember(b,code,8,16,result(b,true),2),false);
  assert.equal(memo.lookup(a,code,8,16),null);
  assert.equal(memo.remember(a,code,8,16,result(a),2),false);
  assert.equal(memo.snapshot().blockedEntries,1);
  memo.clear();
  assert.equal(memo.snapshot().blockedEntries,0);
});

test('entry budget evicts old inputs',()=>{
  const memo=createJitMemo(), pc=0x12345n;
  const code=i=>Uint8Array.of(i&255,(i>>>8)&255,0x90,0xc3);
  for (let i=0;i<=8192;++i)
    assert.equal(memo.remember(pc,code(i),8,16,result(pc),2),true);
  assert.equal(memo.snapshot().entries,8192);
  assert.equal(memo.snapshot().evictions,1);
  assert.equal(memo.lookup(pc,code(0),8,16),null);
  assert.ok(memo.lookup(pc,code(8192),8,16));
});

test('direct output preserves sentinels and checks full bytes after equal prefixes',()=>{
  const memo=createJitMemo(), a=0x12345n, b=0x32345n;
  const code=Uint8Array.of(1,2,3,4,5,6,7,8,9);
  const out=new Uint8Array(64).fill(42);
  assert.ok(memo.remember(a,code,8,16,result(a),3));
  code[8]++;
  assert.equal(memo.replayInto(b,code,8,16,out.buffer,1,60),null);
  code[8]--;
  assert.equal(memo.replayInto(b,code,8,16,out.buffer,1,2).written,undefined);
  assert.ok(out.every(x=>x===42));
  const replay=memo.replayInto(b,code,8,16,out.buffer,1,60);
  assert.deepEqual(out.slice(1,1+replay.written),block(b));
  assert.equal(out[0],42);
  assert.ok(out.subarray(1+replay.written).every(x=>x===42));
  assert.equal(memo.snapshot().directWrites,1);
});
