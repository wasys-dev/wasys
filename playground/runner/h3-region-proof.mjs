// SPDX-License-Identifier: MIT
// CI: run after the paired compiler artifacts and emit-host runtime are staged.
// This uses the ordinary compiler and block-instantiation ABI, not a test
// decoder or a rewritten module.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createSnapshotCompiler} from '../../emit-host/runtime/snapshot-compiler.mjs';
import {createMemoryBlockInstantiator} from '../../emit-host/runtime/snapshot-block.mjs';
import {createFixedPcMemo} from './h3-fixed-pc.mjs';

const options={multiblock:true,tailChaining:true,mem32Table32:true,branchPage:false};
const code=Buffer.from(
  '8d0500000000' +       // lea eax,[rip+0]: FEX can emit frame-relative arithmetic
  'e80d000000' +         // call entry+24
  '4883c007c3' +         // continuation: add rax,7; ret
  '90'.repeat(8) +       // unexecuted gap, still part of the byte dependency
  '4883c003c3', 'hex');  // leaf: add rax,3; ret
const PC=0x400000n, MOVED=0x500000n, LEAF=24n, CONT=11n;
const FRAME=0x1000, EPOCH=0x8000, TAIL=0x9000, STACK=0x7000;
const SENTINEL=0x600000n;
const compilers=[];
function open(name, markers=false,frame=false) {
  const wasm=new WebAssembly.Module(readFileSync('dist/'+name+'.wasm'));
  const c=createSnapshotCompiler(wasm,{dispatch:true,memoryProvider:'external',
    externalProfile:'general',collectMarkers:markers,mem32Table32:true});
  compilers.push(c);
  if(frame) assert.equal(c.preRAColdControl(8,1n),1n,'frame entry mode');
  return c;
}
function compile(c,pc,bytes,limit=64) {
  const r=c.compile(pc,bytes,limit,32,options);
  assert(r.block instanceof Uint8Array,'ordinary JIT result required');
  assert(WebAssembly.validate(r.block),'ordinary Wasm ABI must validate');
  assert.equal(c.getUsedBranchPage(),0n,'no branch-page authorization');
  const span=c.getLastDecodedBytes();
  assert(span>0 && span<=bytes.length,'consumed span must be inside supplied bytes');
  assert(r.telemetry.decoded>0 && r.telemetry.decoded<=limit,'instruction limit');
  return {block:r.block,decoded:r.telemetry.decoded,markers:r.telemetry.markers,
    span,portable:c.preRAColdControl(5),outcome:c.preRAColdControl(10)};
}

// The baseline uses three separately compiled blocks and the real resolver
// ABI. The candidate must perform the two internal transfers without resolving
// them through the host. All stack accesses use the ordinary memory helpers.
function execute(root,pc,children=[],{budget=64,invalidate='',stop=false}={}) {
  const memory=new WebAssembly.Memory({initial:32,maximum:32});
  const table=new WebAssembly.Table({element:'anyfunc',initial:4});
  const view=new DataView(memory.buffer);
  const get64=p=>view.getBigUint64(Number(p),true);
  const set64=(p,v)=>view.setBigUint64(Number(p),BigInt.asUintN(64,BigInt(v)),true);
  const targets=[], accesses=[];
  let triggered=false;
  const runtime={
    __indirect_function_table:table,
    WafexResolveTailTarget(frame) {
      assert.equal(Number(frame),FRAME);
      const rip=get64(FRAME+24);
      targets.push(rip);
      if (stop) return 0n;
      if (rip===pc+LEAF && children.length) return 1n;
      if (rip===pc+CONT && children.length) return 2n;
      return 0n;
    },
    WafexMemoryStore(address,value,frame,width) {
      assert.equal(Number(frame),FRAME);
      assert.equal(width,8);
      assert.equal(Number(address),STACK-8);
      set64(address,value);
      accesses.push(['store',BigInt(address),BigInt(value)]);
      if (invalidate==='push' && !triggered) { set64(EPOCH,2n); triggered=true; }
    },
    WafexMemoryLoad(address,frame,width) {
      assert.equal(Number(frame),FRAME);
      assert.equal(width,8);
      assert([STACK-8,STACK].includes(Number(address)));
      const value=get64(address);
      accesses.push(['load',BigInt(address),value]);
      if (invalidate==='pop' && Number(address)===STACK-8 && !triggered) {
        set64(EPOCH,2n); triggered=true;
      }
      return value;
    },
  };
  const instantiate=createMemoryBlockInstantiator(memory,runtime,
    {general:true,tailChaining:true,mem32Table32:true});
  const run=instantiate(new WebAssembly.Module(root.block)).exports.run;
  if (children.length) {
    assert.equal(children.length,2);
    table.set(1,instantiate(new WebAssembly.Module(children[0].block)).exports.run);
    table.set(2,instantiate(new WebAssembly.Module(children[1].block)).exports.run);
  }
  set64(FRAME+24,pc);          // State.rip
  set64(FRAME+32,0x7777n);     // RAX
  set64(FRAME+32+4*8,STACK);   // RSP
  set64(FRAME+1920,EPOCH);     // global epoch pointer
  set64(FRAME+3344,TAIL);      // local tail cache pointer
  set64(EPOCH,1n); set64(TAIL,1n);
  set64(STACK,SENTINEL);
  view.setUint32(FRAME+4112,budget,true);
  const status=run(BigInt(FRAME));
  return {status,rip:get64(FRAME+24),rax:get64(FRAME+32),
    rsp:get64(FRAME+32+4*8),budget:view.getUint32(FRAME+4112,true),
    pushed:get64(STACK-8),top:get64(STACK),targets,accesses,triggered};
}
function state(r) {
  const {targets,...rest}=r;
  return rest;
}

try {
  const portable=open('h3-compiler',false,true);
  const preserved=open('h3-candidate-compiler',false,true);
  for (const pc of [PC,MOVED]) {
    const a=compile(portable,pc,code), b=compile(preserved,pc,code);
    console.log('H3_PORTABLE',pc,a.portable,b.portable,a.outcome,b.outcome,a.span,b.span);
    assert.equal(a.portable,1n);
    assert.equal(b.portable,1n);
    assert.deepEqual(a.block,b.block,'keep the portable caller byte-exact');
  }
  const base=open('h3-compiler');
  const candidate=open('h3-candidate-compiler');
  const marked=open('h3-candidate-compiler',true);
  assert.equal(code.length,29);
  for (const pc of [PC,MOVED]) {
    const a=compile(base,pc,code);
    const b=compile(candidate,pc,code);
    const m=compile(marked,pc,code);
    console.log('H3_FIXED',pc,a.portable,b.portable,a.outcome,b.outcome,a.span,b.span,a.decoded,b.decoded,m.markers);
    assert.equal(a.portable,0n,'baseline is not relocatable');
    assert.notEqual(a.outcome,30n);
    assert.equal(a.decoded,2);
    assert.equal(a.span,11);
    assert.equal(b.portable,0n,'a call region is never a portable template');
    assert.equal(b.outcome,30n,'must actually compile the merged region');
    assert.equal(b.decoded,6);
    assert.equal(b.span,29,'includes continuation, gap and leaf bytes');
    assert.equal(m.outcome,30n);
    assert.equal(m.portable,0n);
    assert.deepEqual(m.markers,[0,6,11,15,24,28],'actual guest markers in address order');

    const leaf=compile(base,pc+LEAF,code.subarray(24));
    const cont=compile(base,pc+CONT,code.subarray(11,16));
    assert.equal(leaf.decoded,2);
    assert.equal(cont.decoded,2);
    const ref=execute(a,pc,[leaf,cont]);
    const got=execute(b,pc);
    assert.deepEqual(ref.targets,[pc+LEAF,pc+CONT,SENTINEL]);
    assert.deepEqual(got.targets,[SENTINEL],'merged transfers must bypass host resolution');
    assert.deepEqual(state(got),state(ref),'all frame, budget and stack effects');
    assert.equal(got.status,0n);
    assert.equal(got.rip,SENTINEL);
    assert.equal(got.rax,pc+16n);
    assert.equal(got.rsp,BigInt(STACK+8));
    assert.equal(got.pushed,pc+CONT);
    assert.equal(got.budget,58);

    const yielded=execute(b,pc,[],{budget:2});
    assert.equal(yielded.status,0n);
    assert.equal(yielded.rip,pc+LEAF,'budget must stop before the leaf');
    assert.equal(yielded.rax,pc+6n);
    assert.equal(yielded.rsp,BigInt(STACK-8));
    assert.equal(yielded.budget,0);
    for (const [where,rip,rax,rsp] of [
      ['push',pc+LEAF,pc+6n,STACK-8],
      ['pop',pc+CONT,pc+9n,STACK],
    ]) {
      const revoked=execute(b,pc,[],{invalidate:where,stop:true});
      assert(revoked.triggered,'epoch change must occur in the real memory helper');
      assert.equal(revoked.status,0n);
      assert.equal(revoked.rip,rip,'epoch change must exit before the next region');
      assert.equal(revoked.rax,rax,'no instructions from the revoked region may run');
      assert.equal(revoked.rsp,BigInt(rsp));
    }

    const memo=createFixedPcMemo();
    try {
      const result={block:b.block,telemetry:{decoded:b.decoded}};
      assert(memo.remember('jit',pc,code,64,32,result,b.span));
      assert.equal(memo.lookup('jit',pc,code,64,32)?.consumed,29);
      assert.equal(memo.lookup('jit',pc+0x100000n,code,64,32),null,'fixed PC only');
      for (const offset of [20,24,28]) {
        const changed=Buffer.from(code); changed[offset]^=1;
        assert.equal(memo.lookup('jit',pc,changed,64,32),null,'all supplied bytes checked');
      }
      assert.equal(memo.lookup('jit',pc,code,63,32),null,'limit is part of the key');
    } finally { memo.release(); }
  }

  const noRet=Buffer.from(code); noRet[28]=0x90;
  const overlap=Buffer.from(code); overlap[15]=0x90;
  const longLeaf=Buffer.concat([code.subarray(0,24),Buffer.from('90'.repeat(13)+'c3','hex')]);
  for (const [name,bytes,limit] of [
    ['no-ret',noRet,64],
    ['continuation-overlap',overlap,64],
    ['batch-leaf-budget',longLeaf,64],
    ['missing-leaf',code.subarray(0,16),64],
    ['caller-budget',code,3],
    ['instruction-budget',code,4],
    ['single-instruction',code,1],
  ]) {
    const a=compile(base,PC,bytes,limit);
    const b=compile(candidate,PC,bytes,limit);
    assert.notEqual(b.outcome,30n,name+' must not merge');
    assert.equal(b.portable,a.portable,name+' original binding result');
    assert.equal(b.outcome,a.outcome,name+' original binding outcome');
    assert.equal(b.decoded,a.decoded,name+' caller instruction count restored');
    assert.equal(b.span,a.span,name+' caller byte span restored');
    assert.deepEqual(execute(b,PC,[],{stop:true}),execute(a,PC,[],{stop:true}),
      name+' caller execution restored');
  }
  console.log('H3_REGION_PROOF_OK: fixed PC, markers, full span, budget, epoch and fallback');
} finally {
  for (const c of compilers) c.close();
}
