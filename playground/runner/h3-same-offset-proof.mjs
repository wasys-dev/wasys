// SPDX-License-Identifier: MIT
// CI only: build the candidate with WAFEX_H3_REGION_MEMBERS=1, then run:
//   node runner/h3-resident-safety.mjs /path/to/candidate-compiler.wasm
// One instance serves the original and page-relocated origins. The negative
// control deliberately bypasses the gate to expose a wrong-offset dispatch.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createSnapshotCompiler} from '../../emit-host/runtime/snapshot-compiler.mjs';
import {createMemoryBlockInstantiator} from '../../emit-host/runtime/snapshot-block.mjs';

// lea rax,[rip+0]; call leaf; add rax,7; ret; padding; leaf: add rax,3; ret.
// Use a 64-bit LEA: a 32-bit RIP result is not a frame-relative proof.
const code=Buffer.from('488d0500000000'+'e80c000000'+'4883c007c3'+
  '90'.repeat(7)+'4883c003c3','hex');
const CONT=12n, LEAF=24n, STOP=0x600000n, PAGE_MASK=4095n;
const FRAME=0x1000, EPOCH=0x8000, TAIL=0x9000, STACK=0x7000;
const options={tailChaining:true,mem32Table32:true,branchPage:false};
const compiler=createSnapshotCompiler(new WebAssembly.Module(readFileSync(process.argv[2])),
  {dispatch:true,memoryProvider:'external',externalProfile:'general',
   collectMarkers:false,mem32Table32:true});
const json=v=>JSON.stringify(v,(_,x)=>typeof x==='bigint' ? '0x'+x.toString(16) : x);

function compile(pc,bytes,multi) {
  const result=compiler.compile(pc,bytes,multi?64:32,32,{...options,multiblock:multi});
  assert(result.block instanceof Uint8Array && WebAssembly.validate(result.block),'valid JIT block');
  assert.equal(compiler.getUsedBranchPage(),0n,'no second-page dependency');
  const span=compiler.getLastDecodedBytes();
  assert(Number.isSafeInteger(span) && span>0 && span<=bytes.length,'decoded span');
  const count=Number(compiler.preRAColdControl(12,0n));
  assert(Number.isSafeInteger(count) && count>=0 && count<=256,'member count');
  const members=Array.from({length:count},(_,i)=>Number(compiler.preRAColdControl(13,BigInt(i))));
  assert.equal(BigInt.asUintN(64,compiler.preRAColdControl(13,BigInt(count))),0xffffffffffffffffn);
  return {block:Uint8Array.from(result.block),span,members,
    portable:compiler.preRAColdControl(5,0n),aligned:compiler.preRAColdControl(17,0n),
    outcome:compiler.preRAColdControl(10,0n)};
}

function install(block,children={}) {
  const memory=new WebAssembly.Memory({initial:32,maximum:32});
  const table=new WebAssembly.Table({element:'anyfunc',initial:4});
  const view=new DataView(memory.buffer);
  const get=p=>view.getBigUint64(Number(p),true);
  const set=(p,v)=>view.setBigUint64(Number(p),BigInt.asUintN(64,BigInt(v)),true);
  let base=0n;
  const targets=[], accesses=[];
  const runtime={
    __indirect_function_table:table,
    WafexResolveTailTarget(frame) {
      assert.equal(Number(frame),FRAME);
      const rip=get(FRAME+24);
      targets.push(rip);
      if (rip===base+LEAF && children.leaf) return 1n;
      if (rip===base+CONT && children.cont) return 2n;
      return 0n;
    },
    WafexMemoryStore(address,value,frame,width) {
      assert.equal(Number(frame),FRAME);
      assert.equal(width,8);
      assert.equal(Number(address),STACK-8,'unexpected store');
      set(address,value);
      accesses.push(['store',BigInt(address),BigInt(value)]);
    },
    WafexMemoryLoad(address,frame,width) {
      assert.equal(Number(frame),FRAME);
      assert.equal(width,8);
      assert([STACK-8,STACK,STACK+8].includes(Number(address)),'unexpected load');
      const value=get(address);
      accesses.push(['load',BigInt(address),value]);
      return value;
    },
  };
  const instantiate=createMemoryBlockInstantiator(memory,runtime,
    {general:true,tailChaining:true,mem32Table32:true});
  const load=bytes=>instantiate(new WebAssembly.Module(bytes)).exports.run;
  const run=load(block);
  if (children.leaf) table.set(1,load(children.leaf));
  if (children.cont) table.set(2,load(children.cont));
  return (origin,offset,budget)=>{
    base=origin;
    new Uint8Array(memory.buffer).fill(0);
    targets.length=accesses.length=0;
    set(FRAME+24,base+offset);
    for (let reg=0;reg<16;reg++) set(FRAME+32+8*reg,0x7777n+BigInt(reg)*0x101n);
    set(FRAME+32+4*8,STACK);
    set(FRAME+1920,EPOCH);
    set(FRAME+3344,TAIL);
    set(EPOCH,1n); set(TAIL,1n);
    set(STACK,offset===LEAF?base+CONT:STOP);
    set(STACK+8,STOP);
    view.setUint32(FRAME+4112,budget,true);
    const status=run(BigInt(FRAME));
    const remaining=view.getUint32(FRAME+4112,true);
    assert(remaining<=budget,'budget increased');
    return {state:{status,pc:get(FRAME+24),
      regs:Array.from({length:16},(_,i)=>get(FRAME+32+8*i)),
      remaining,pushed:get(STACK-8),top:get(STACK),next:get(STACK+8),
      accesses:accesses.slice()},targets:targets.slice()};
  };
}

// This is a fixture host check, not a substitute for the production host's
// fresh page/permission/generation authorization. Only whole-page shifts of
// the root, the exact original bytes and compiler-reported entries are used.
function bindCandidate(artifact,root,entry,bytes) {
  if (typeof root!=='bigint' || typeof entry!=='bigint' ||
      root<=0n || root>=1n<<47n || (root&PAGE_MASK)!==(artifact.root&PAGE_MASK) ||
      !(bytes instanceof Uint8Array) || bytes.length!==artifact.input.length ||
      root+BigInt(artifact.span)>((root&~PAGE_MASK)+4096n)) return null;
  const delta=entry-root;
  if (delta<0n || delta>=BigInt(artifact.span) ||
      !artifact.members.includes(Number(delta))) return null;
  for (let i=0;i<bytes.length;i++) if (bytes[i]!==artifact.input[i]) return null;
  return (budget)=>artifact.invoke(root,delta,budget);
}

function checkAlignedTrailer(block,pc) {
  const end=block.length;
  assert(end>=27,'short module');
  assert.deepEqual(Buffer.from(block.subarray(end-19,end-8)),
    Buffer.from([0,17,8,...Buffer.from('wafex.ap')]),'aligned-only trailer');
  assert.equal(new DataView(block.buffer,block.byteOffset+end-8,8).getBigUint64(0,true),pc,
    'trailer root');
}

let sameInstanceRuns=0, interiorRuns=0, rejected=0, wrongOffsetDetected=0, legacyRejected=0;
try {
  assert.equal(compiler.preRAColdControl(14,0n),0x524d0001n,'region members capability');
  for (const pageOffset of [0n,0x80n]) {
    const root=0x400000n+pageOffset, moved=0x630000n+pageOffset;
    assert.equal(compiler.preRAColdControl(8,1n),1n,'frame entry mode');
    assert.equal(compiler.preRAColdControl(15,0n),0n,'fixed-region pin disabled');
    assert.equal(compiler.preRAColdControl(16,1n),1n,'same-offset page-origin mode');
    const original=compile(root,code,true);
    assert.equal(original.span,code.length,'full fixture span');
    assert.equal(original.portable,0n,'legacy unrestricted frame must not certify aligned code');
    assert.equal(original.aligned,1n,'independent aligned frame certificate');
    checkAlignedTrailer(original.block,root);
    assert.deepEqual(original.members,[0,Number(CONT),Number(LEAF)],'all callable entries required');
    const fresh=compile(moved,code,true);
    assert.equal(fresh.span,original.span);
    assert.equal(fresh.portable,0n,'fresh aligned code must not certify legacy frame');
    assert.equal(fresh.aligned,1n,'fresh moved module must also certify');
    checkAlignedTrailer(fresh.block,moved);
    assert.deepEqual(fresh.members,original.members,'same relative entries');

    // The very same run export is used for both origins and all three entries.
    const artifact={...original,root,input:Uint8Array.from(code),invoke:install(original.block)};
    const freshRun=install(fresh.block);

    // Shift the entire identical source by CONT within the page. A fresh
    // compile at that root starts at the LEA. Bypassing the host gate on the
    // old instance instead dispatches to its continuation at the old offset.
    const wrongRoot=moved+CONT;
    const wrongFresh=compile(wrongRoot,code,true);
    assert.equal(wrongFresh.portable,0n);
    assert.equal(wrongFresh.aligned,1n);
    checkAlignedTrailer(wrongFresh.block,wrongRoot);
    assert.equal(wrongFresh.span,original.span);
    assert.deepEqual(wrongFresh.members,original.members);
    assert.equal(bindCandidate(artifact,wrongRoot,wrongRoot,code),null,'shifted root must be denied');
    assert.equal(bindCandidate(artifact,wrongRoot,wrongRoot+LEAF,code),null,'shifted interior must be denied');
    const rawWrong=artifact.invoke(wrongRoot,0n,64);
    const correctWrong=install(wrongFresh.block)(wrongRoot,0n,64);
    const oldContinuation=artifact.invoke(moved,CONT,64);
    assert.deepEqual(rawWrong.state,oldContinuation.state,'wrong offset selects old continuation');
    assert.equal(rawWrong.state.status,0n);
    assert.equal(rawWrong.state.remaining,62);
    assert.equal(rawWrong.state.regs[0],0x777en);
    assert.equal(correctWrong.state.status,0n);
    assert.equal(correctWrong.state.remaining,58);
    assert.equal(correctWrong.state.regs[0],wrongRoot+17n);
    assert.equal(correctWrong.state.pushed,wrongRoot+CONT);
    assert.notDeepEqual(rawWrong.state,correctWrong.state,'unsafe shifted reuse must differ');
    ++wrongOffsetDetected;

    assert.equal(compiler.preRAColdControl(16,0n),0n);
    assert.equal(compiler.preRAColdControl(8,0n),0n);
    for (const origin of [root,moved]) {
      const caller=compile(origin,code,false).block;
      const leaf=compile(origin+LEAF,code.subarray(Number(LEAF)),false).block;
      const cont=compile(origin+CONT,code.subarray(Number(CONT),Number(LEAF)),false).block;
      const children={leaf,cont};
      const references=new Map([[0n,install(caller,children)],
        [LEAF,install(leaf,children)],[CONT,install(cont,children)]]);
      for (const offset of [0n,LEAF,CONT]) {
        const invoke=bindCandidate(artifact,origin,origin+offset,code);
        assert(invoke,'authorized entry must bind');
        for (const budget of [0,1,2,3,4,5,6,7,64]) {
          const got=invoke(budget);
          const split=references.get(offset)(origin,offset,budget);
          assert.deepEqual(got.state,split.state,'split reference '+json({origin,offset,budget}));
          if (origin===moved) {
            assert.deepEqual(got.state,freshRun(origin,offset,budget).state,
              'fresh moved JIT '+json({origin,offset,budget}));
          }
          if (budget===64) {
            assert.equal(got.state.status,0n);
            assert.equal(got.state.pc,STOP);
            assert.deepEqual(got.targets,[STOP],'all internal calls and returns stay in module');
            assert.equal(got.state.remaining,offset===0n?58:offset===LEAF?60:62);
            const expected=offset===0n ? origin+17n : offset===LEAF ? 0x7781n : 0x777en;
            assert.equal(got.state.regs[0],expected,'RIP-relative LEA and relative call/return');
            // Direct leaf entry starts with both the continuation and STOP on
            // the stack. Root entry first pushes the continuation itself.
            assert.equal(got.state.regs[4],BigInt(STACK+(offset===LEAF ? 16 : 8)),'committed stack');
            if (offset===0n) assert.equal(got.state.pushed,origin+CONT,'pushed return PC');
          }
          sameInstanceRuns++;
          if (offset!==0n) interiorRuns++;
        }
      }
    }
    // Never invoke the compiled body on these inputs. Even the same byte
    // sequence at a different page offset is not the certified template.
    const changed=Uint8Array.from(code);
    changed[0]^=1;
    for (const [badRoot,badEntry,bytes] of [
      [moved+1n,moved+1n,code], [moved+1n,moved+1n+LEAF,code],
      [moved,moved+1n,code], [moved,moved+CONT+1n,code], [moved,moved,changed],
      [moved,moved,code.subarray(0,code.length-1)],
    ]) {
      assert.equal(bindCandidate(artifact,badRoot,badEntry,bytes),null,'reject wrong offset/bytes');
      rejected++;
    }

    // The old frame policy pins multi-entry regions to the original PC.
    // Exercise a real interior entry on that fixed module, then show that
    // moving the same instance to a different page is not a valid binding.
    assert.equal(compiler.preRAColdControl(8,1n),1n);
    assert.equal(compiler.preRAColdControl(15,1n),1n,'legacy fixed-region policy');
    const legacy=compile(root,code,true);
    assert.equal(legacy.portable,0n,'legacy multi-entry cannot use unrestricted frame binding');
    assert.equal(legacy.aligned,0n,'legacy module cannot have aligned certificate');
    assert.equal(legacy.outcome,9n,'legacy region pinned to original PC');
    assert.deepEqual(legacy.members,original.members);
    assert.equal(compiler.preRAColdControl(15,0n),0n);
    assert.equal(compiler.preRAColdControl(8,0n),0n);
    const legacyRun=install(legacy.block);
    assert.deepEqual(legacyRun(root,LEAF,64).state,artifact.invoke(root,LEAF,64).state,
      'legacy interior at original PC');
    assert.throws(()=>legacyRun(moved,LEAF,64),WebAssembly.RuntimeError,
      'legacy fixed-PC interior must reject a moved entry');
    ++legacyRejected;
    console.log('H3_SAME_OFFSET_CASE '+json({root,moved,members:original.members,span:original.span}));
  }
  assert(sameInstanceRuns>0 && interiorRuns>0 && rejected>0 && wrongOffsetDetected>0 && legacyRejected>0);
  console.log('H3_RESIDENT_SAFETY_OK '+json({sameInstanceRuns,interiorRuns,rejected,
    wrongOffsetDetected,legacyRejected}));
} finally { compiler.close(); }
