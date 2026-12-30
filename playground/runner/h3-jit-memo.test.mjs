// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createJitMemo,matchesJitBlock,isBoundaryJitRequest,isPfnJitRequest,isPfnFrameBlock,isAlignedFrameBlock} from './h3-jit-memo.mjs';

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

test('PFN eligibility requires the whole live single-page window',()=>{
  const pc=0x12000n, bytes=new Uint8Array(960);
  assert.equal(isPfnJitRequest(pc,bytes,64,16),true);
  assert.equal(isPfnJitRequest(pc,new Uint8Array(961),64,16),false);
  assert.equal(isPfnJitRequest(0x12fffn,Uint8Array.of(1,2),1,16),false);
  assert.equal(isPfnJitRequest((1n<<47n)-1n,Uint8Array.of(1,2),1,16),false);
  assert.equal(isPfnJitRequest(pc,bytes,65,16),false);
  assert.equal(isPfnJitRequest(pc,bytes,1,0),false);
  assert.throws(()=>createJitMemo({pfn:true}),TypeError);
});

test('only a verified ordinary frame result can carry a PFN receipt',()=>{
  const a=0x12000n, b=0x22000n, code=Uint8Array.from({length:960},(_,i)=>i&255);
  const frameResult=pc=>{
    const b=block(pc); b.set([102,112],17);
    return {block:b,telemetry:{decoded:2}};
  };
  const memo=createJitMemo({frame:true,pfn:true}), fresh=frameResult(a);
  assert.equal(isPfnFrameBlock(fresh.block,a),true);
  assert.equal(isPfnFrameBlock(block(a),a),false);
  assert.equal(memo.remember(a,code,8,16,fresh,3),true);
  assert.equal(memo.lookup(b,code,8,16).pfnCertified,false);
  assert.equal(memo.certify(a,code,8,16,{...fresh,coldDeclined:true},3),false);
  assert.equal(memo.certify(a,code,8,16,frameResult(a),4),false);
  assert.equal(memo.certify(a,code,8,16,{...fresh,block:block(a)},3),false);
  assert.equal(memo.certify(a,code,8,16,fresh,3),true);
  assert.equal(memo.lookup(b,code,8,16).pfnCertified,true);
  const changed=code.slice(); changed[959]^=1; // Beyond the decoded instructions.
  assert.equal(memo.lookup(b,changed,8,16),null);
  assert.equal(memo.lookup(b,code.subarray(0,959),8,16),null);
  assert.equal(memo.lookup(b,code,7,16),null);
  assert.equal(memo.lookup(b,code,8,17),null);
  const alternate=block(a,true); alternate.set([102,112],20); // another valid frame body
  assert.equal(memo.remember(a,code,8,16,
    {...frameResult(a),block:alternate},3),false);
  assert.equal(memo.lookup(b,code,8,16),null); // Conflict poisons the receipt.
  assert.equal(memo.certify(a,code,8,16,fresh,3),false);
  memo.clear();
  assert.equal(memo.lookup(b,code,8,16),null);
});

test('aligned region frames require a compiler receipt and preserve the page offset',()=>{
  const a=0x12345n, moved=0x22345n, shifted=0x22346n;
  const code=Uint8Array.of(1,2,3,4);
  const aligned=pc=>{
    const b=block(pc); b.set([97,112],17); // wafex.ap
    return {block:b,telemetry:{decoded:2}};
  };
  assert.throws(()=>createJitMemo({alignedOrigin:true}),TypeError);
  const boundaryMemo=createJitMemo({frame:true,boundary:true,pfn:true,alignedOrigin:true});
  const edge=0x12ffan, edgeCode=Uint8Array.from({length:15},(_,i)=>i+1);
  assert.equal(boundaryMemo.remember(edge,edgeCode,1,16,aligned(edge),8,true,[0,2]),false);
  assert.equal(isAlignedFrameBlock(aligned(a).block,a),true);
  assert.equal(isAlignedFrameBlock(block(a),a),false);
  const legacy=createJitMemo({frame:true});
  assert.equal(legacy.remember(a,code,8,16,aligned(a),2,true),false);
  const memo=createJitMemo({frame:true,boundary:true,pfn:true,alignedOrigin:true});
  assert.equal(memo.remember(a,code,8,16,aligned(a),2),false);
  assert.equal(memo.remember(a,code,8,16,aligned(a),3,true),false);
  assert.equal(memo.remember(a,code,8,16,aligned(a),3,true,[0,3]),false);
  assert.equal(memo.remember(a,code,8,16,aligned(a),3,true,[0,2]),true);
  const hit=memo.lookup(moved,code,8,16);
  assert.equal(hit.moved,true);
  assert.deepEqual(hit.result.block,aligned(a).block); // Original compiler trailer.
  assert.equal(hit.sourcePC,a);
  assert.equal(hit.alignedRequest.originPC,a);
  assert.deepEqual(hit.alignedOffsets,[0,2]);
  hit.alignedOffsets[1]=1;
  assert.deepEqual(memo.lookup(moved,code,8,16).alignedOffsets,[0,2]);
  assert.equal(memo.lookup(shifted,code,8,16),null);
  assert.equal(memo.lookup(moved,Uint8Array.of(1,2,3,5),8,16),null);
  assert.equal(memo.lookup(moved,code,7,16),null);
  assert.equal(memo.lookup(moved,code,8,17),null);
  assert.equal(matchesJitBlock(aligned(moved).block,hit.result.block,moved,a,true,true),true);
  assert.equal(matchesJitBlock(aligned(moved).block,hit.result.block,moved,shifted,true,true),false);
  const direct=memo.lookup(moved,code,8,16,true);
  assert.equal(direct.result.block,undefined);
  const destination=new Uint8Array(direct.blockLength);
  assert.equal(memo.copyAligned(direct,moved,destination),true);
  assert.deepEqual(destination,aligned(a).block);
  assert.equal(memo.copyAligned(direct,shifted,destination),false);
  assert.equal(memo.copyAligned(direct,moved,destination.subarray(1)),false);
  assert.equal(memo.matchesAligned(direct,moved,aligned(moved).block),true);
  const corrupt=aligned(moved).block; corrupt[0]^=1;
  assert.equal(memo.matchesAligned(direct,moved,corrupt),false);
  destination[0]^=1;
  assert.equal(memo.copyAligned(direct,moved,destination),true);
  assert.deepEqual(destination,aligned(a).block);
  const mixed=new Uint8Array(8+19+19);
  mixed.set(block(a)); mixed.set(aligned(a).block.subarray(8),27);
  assert.equal(memo.remember(a,code,8,16,{...aligned(a),block:mixed},3,true,[0,2]),false);
  assert.equal(memo.remember(a,code,8,16,aligned(a),3,true,[0,1]),false);
  assert.equal(memo.lookup(moved,code,8,16),null);
  memo.clear();
  assert.equal(memo.copyAligned(direct,moved,destination),false);
  assert.equal(memo.matchesAligned(direct,moved,aligned(moved).block),false);
  assert.equal(memo.lookup(moved,code,8,16),null);
});
