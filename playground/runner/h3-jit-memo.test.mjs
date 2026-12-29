// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createJitMemo,isBoundaryJitRequest} from './h3-jit-memo.mjs';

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

test('a rolling scan cannot displace a validated repeated translation at the same budget',()=>{
  const pc=0x2000n, code=i=>Uint8Array.of(i&255,i>>8,0xc3);
  for (const opts of [{protect:true},{room:true},{}]) {
    const m=createJitMemo(opts), value=result(pc);
    m.remember(pc,code(0),8,16,value,3);
    assert.ok(m.lookup(pc,code(0),8,16));
    for (let i=1;i<=8192;++i) m.remember(pc,code(i),8,16,value,3);
    assert.equal(!!m.lookup(pc,code(0),8,16),!!(opts.protect || opts.room));
    assert.equal(m.snapshot().entries,opts.room?8193:8192);
    if (opts.protect) {
      assert.equal(m.snapshot().hotEntries,1);
      assert.equal(m.remember(pc,code(0),8,16,result(pc,true),3),false);
      assert.equal(m.snapshot().hotBytes,0);
      assert.equal(m.lookup(pc,code(0),8,16),null);
    }
    m.clear();
    assert.equal(m.snapshot().bytes+m.snapshot().hotBytes+m.snapshot().entries,0);
  }
});

test('the JIT and decline queues retain separate identities under one fixed budget',()=>{
  const a=createJitMemo({room:true}), b=createJitMemo({small:true});
  assert.equal(a.snapshot().maxBytes+b.snapshot().maxBytes,64*1024*1024);
  assert.equal(a.snapshot().maxEntries+b.snapshot().maxEntries,16384);
  const pc=0x2000n, code=i=>Uint8Array.of(i&255,i>>8,0xc3);
  assert.ok(a.remember(pc,code(0),8,16,result(pc),3));
  assert.equal(b.lookup(pc,code(0),8,16),null);
  for (let i=0;i<=4096;++i) b.remember(pc,code(i),8,16,result(pc,true),3);
  assert.equal(b.snapshot().entries,4096);
  assert.equal(b.lookup(pc,code(0),8,16),null);
  assert.ok(a.lookup(pc,code(0),8,16));
});

test('cross-page frame entries require the complete one-instruction fetch',()=>{
  const pc=0x12ffan, moved=0x22ffan;
  const code=Uint8Array.from({length:15},(_,i)=>0x80+i);
  const frameResult=p=>{
    const b=block(p);
    b.set([102,112],17); // wafex.fp
    return {block:b,telemetry:{decoded:1}};
  };
  const normal=createJitMemo({frame:true});
  assert.equal(normal.remember(pc,code,1,16,frameResult(pc),8),false);
  assert.throws(()=>createJitMemo({boundary:true}),TypeError);
  const memo=createJitMemo({frame:true,boundary:true});
  assert.equal(isBoundaryJitRequest(pc,code,1),true);
  assert.equal(memo.remember(pc,code,1,16,frameResult(pc),6),false);
  assert.equal(memo.remember(pc,code,1,16,
    {...frameResult(pc),telemetry:{decoded:2}},8),false);
  for (const field of ['needPage','needBranchPage','coldIR','coldDeclined'])
    assert.equal(memo.remember(pc,code,1,16,{...frameResult(pc),[field]:true},8),false);
  assert.equal(memo.remember(pc,code,2,16,frameResult(pc),8),false);
  assert.equal(memo.remember(pc,code.subarray(0,14),1,16,frameResult(pc),8),false);
  assert.equal(memo.remember((1n<<47n)-6n,code,1,16,frameResult((1n<<47n)-6n),8),false);
  assert.equal(memo.remember(pc,code,1,16,frameResult(pc),8),true);
  const hit=memo.lookup(moved,code,1,16);
  assert.equal(hit.moved,true);
  assert.equal(hit.consumed,8);
  assert.equal(new DataView(hit.result.block.buffer).getBigUint64(19,true),moved);
  assert.equal(memo.lookup(pc,code.subarray(0,6),1,16),null); // First fetch alone.
  const changed=code.slice(); changed[14]^=1;
  assert.equal(memo.lookup(pc,changed,1,16),null);
  assert.equal(memo.lookup(pc+1n,code,1,16),null);
  assert.equal(memo.lookup(pc,code,1,17),null);
  memo.clear();
  assert.equal(memo.lookup(pc,code,1,16),null);
});

test('scan window protects hits while bounding a sequential scan',()=>{
  assert.throws(()=>createJitMemo({scanWindow:'yes'}),/Scan window/);
  assert.throws(()=>createJitMemo({scanWindow:true,protect:true}),/Scan window/);
  const memo=createJitMemo({scanWindow:true}), pc=0x12345n;
  const key=i=>Uint8Array.of(i&255,(i>>>8)&255,0x90);
  const compiled=result(pc);
  for(let i=0;i<8192;++i) assert.equal(memo.remember(pc,key(i),8,16,compiled,2),true);
  for(let i=0;i<1024;++i) assert.ok(memo.lookup(pc,key(i),8,16));
  for(let i=8192;i<10240;++i) assert.equal(memo.remember(pc,key(i),8,16,compiled,2),true);
  const s=memo.snapshot();
  assert.ok(s.entries<=s.maxEntries && s.bytes<=s.maxBytes);
  assert.ok(s.scanWindow.sampled>0 && s.scanWindow.promoted>0 && s.evictions>0);
  assert.equal(s.scanWindow.probationEntries+s.hotEntries,s.entries);
  assert.equal(s.scanWindow.probationBytes+s.hotBytes,s.bytes);
  assert.ok(memo.lookup(pc+4096n,key(0),8,16)); // previously hit entry survives
  assert.equal(memo.lookup(pc,key(2048),8,16),null);
  assert.equal(memo.lookup(pc,Uint8Array.of(0,0,0x91),8,16),null);
  memo.clear();
  assert.deepEqual([memo.snapshot().entries,memo.snapshot().bytes,
    memo.snapshot().scanWindow.probationEntries],[0,0,0]);
});

test('scan window preserves conflict poisoning and the byte ceiling',()=>{
  const memo=createJitMemo({scanWindow:true,small:true,rebalance:true});
  const pc=0x12345n, code=Uint8Array.of(1,2,3);
  assert.equal(memo.remember(pc,code,8,16,result(pc),2),true);
  assert.equal(memo.remember(pc,code,8,16,result(pc,true),2),false);
  assert.equal(memo.lookup(pc,code,8,16),null);
  assert.equal(memo.snapshot().blockedEntries,1);
  memo.clear();

  // A valid custom section makes the module payload large without changing
  // its final PC field. The shared byte budget must still bound retention.
  const payload=1024*1024, leb=[];
  let n=payload+1;
  do { const b=n&127; n=Math.floor(n/128); leb.push(b|(n?128:0)); } while(n);
  const base=block(pc);
  const large=new Uint8Array(8+1+leb.length+1+payload+19);
  large.set(base.subarray(0,8));
  large[8]=0; large.set(leb,9); large[9+leb.length]=0;
  large.set(base.subarray(8),large.length-19);
  for(let i=0;i<10;++i) {
    const key=Uint8Array.of(i,0x42);
    assert.equal(memo.remember(pc,key,8,16,{block:large,telemetry:{decoded:1}},1),true);
    assert.ok(memo.lookup(pc,key,8,16));
    assert.ok(memo.snapshot().bytes<=memo.snapshot().maxBytes);
  }
  assert.ok(memo.snapshot().evictions>0);
  memo.clear();
});
