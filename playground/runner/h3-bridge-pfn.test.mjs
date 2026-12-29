// SPDX-License-Identifier: MIT
// Run after stage-h3 has copied the bridge into the isolated SDK.
import test from 'node:test';
import assert from 'node:assert/strict';

test('PFN receipts apply only to completed ordinary JIT requests', {
  skip:process.env.H3_STAGED_BRIDGE!=='1',
}, async()=>{
  const {createH3Execution}=await import(new URL(
    '../dist/off/@wasys-dev/unkernel/dist/trackb/h3-bridge.mjs',import.meta.url));
  const flags={h3CirMemo:false,h3Portable:true,h3MaxMiB:32,h3Dynamic:false,
    h3ContentSets:false,pageWindows:false,h3Rel32:false,h3WarmRecord:null,h3Fixed:false,
    h3ColdGlobal:null,h3FrameBinding:true,h3FramePfn:true,h3Boundary:false,h3Joint:false,
    h3PcMode:'replay',h3Rolling:false,h3Online:false,h3FirstUse:true,h3Diagnostic:null,
    h3BodyProof:false,h3Prefix:false,h3InheritHot:false};
  const saved=new Map([...Object.keys(flags),'setPortablePhase','readH3Stats']
    .map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  Object.assign(globalThis,flags);
  try {
    const mem=new WebAssembly.Memory({initial:1}), source=new Uint8Array(mem.buffer,32,8);
    source.set([0x48,0x89,0xc0,0x90,0x90,0x90,0x90,0x90]);
    let compiles=0, proof=true, branch=0n, frame=true, clears=0;
    const compiler={
      preRAColdControl:op=>op===5 && !proof ? 0n : 1n,
      getPreRAColdStats:()=>({}), getUsedBranchPage:()=>branch,
      getLastDecodedBytes:()=>2, clearBranchPage:()=>{ ++clears; },
      compile:pc=>{
        ++compiles;
        const block=new Uint8Array(27);
        block.set([0,97,115,109,1,0,0,0,0,17,8,119,97,102,101,120,46,
          frame ? 102 : 112,frame ? 112 : 99]);
        new DataView(block.buffer).setBigUint64(19,pc,true);
        return {block,telemetry:{decoded:2}};
      },
    };
    const kernel=Object.fromEntries(['set_enabled','rebind_set_enabled','anti_churn_set_enabled',
      'can_attempt','stage_draft','exec_stats','chain_set_enabled','chain_stats']
      .map(n=>['kwfex_abi10_cir_'+n,()=>0]));
    kernel.kwfex_abi10_cir_set_enabled=()=>1;
    const api=createH3Execution('hybrid',compiler,()=>({take_consumed_bytes:()=>2}),
      ()=>mem,()=>kernel,{coldSB:3,ac:0,threshold:64,chainMode:0});
    globalThis.setPortablePhase('record');
    const run=(pc,ptr=32,cap=256)=>api.imports.compile_snapshot(pc,ptr,8,128,256,cap,8);
    const take=()=>api.imports.take_consumed_bytes();
    assert.equal(run(0x12000n),27);
    assert.equal(take(),0x40000002);
    assert.equal(run(0x22000n),27);
    assert.equal(take(),0x40000002);
    assert.equal(compiles,1); // full-window frame replay

    source[7]^=1; proof=false;
    assert.equal(run(0x12000n),27); assert.equal(take(),2);
    proof=true; branch=1n;
    assert.equal(run(0x12000n),27); assert.equal(take(),2);
    branch=0n; frame=false;
    assert.equal(run(0x12000n),27); assert.equal(take(),2);
    frame=true;
    assert.equal(run(0x12001n,32,1),0); assert.equal(take(),2);

    assert.equal(run(0x12000n),27); // leave a receipt pending
    assert.equal(api.imports.compile_snapshot_2page(
      0x12000n,32,8,0n,0,0,128,256,256,8,0),27);
    assert.equal(take(),2); assert.equal(clears,1);

    assert.equal(run(0x12000n),27);
    assert.throws(()=>run(0x12000n,65535),RangeError);
    assert.equal(take(),2); // failed next request cannot inherit the receipt
  } finally {
    for (const [key,desc] of saved) {
      if (desc) Object.defineProperty(globalThis,key,desc);
      else delete globalThis[key];
    }
  }
});
