// SPDX-License-Identifier: MIT
// CI only. Build the compiler with WAFEX_H3_REGION_MEMBERS=1, then run:
//   node runner/h3-fixed-entry.mjs /path/to/snapshot-compiler.wasm
// Uses the normal run(frame) ABI: RIP is the actual requested entry, including
// interior entries. The reference independently compiles each guest suffix.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createSnapshotCompiler} from '../../emit-host/runtime/snapshot-compiler.mjs';
import {createMemoryBlockInstantiator} from '../../emit-host/runtime/snapshot-block.mjs';

const code=Buffer.from(
  '8d0500000000' +        // lea eax,[rip+0]
  'e80d000000' +          // call entry+24
  '4883c007c3' +          // continuation: add rax,7; ret
  '90'.repeat(8) +
  '4883c003c3', 'hex');   // leaf: add rax,3; ret
const PC=0x400000n, MOVED=0x630000n, LEAF=24n, CONT=11n, STOP=0x600000n;
const FRAME=0x1000, EPOCH=0x8000, TAIL=0x9000, STACK=0x7000;
const compiler=createSnapshotCompiler(new WebAssembly.Module(readFileSync(process.argv[2])),
  {dispatch:true,memoryProvider:'external',externalProfile:'general',
   collectMarkers:false,mem32Table32:true});
assert.equal(compiler.preRAColdControl(14),0x524d0001n,'region metadata not built');

function compile(pc,bytes,multi) {
  const result=compiler.compile(pc,bytes,multi?64:32,32,
    {multiblock:multi,tailChaining:true,mem32Table32:true,branchPage:false});
  assert(result.block instanceof Uint8Array,'ordinary JIT result required');
  assert(WebAssembly.validate(result.block),'invalid Wasm');
  assert.equal(compiler.getUsedBranchPage(),0n,'second page not authorized');
  const span=compiler.getLastDecodedBytes();
  assert(Number.isSafeInteger(span) && span>0 && span<=bytes.length,'invalid byte span');
  const count=Number(compiler.preRAColdControl(12));
  assert(Number.isSafeInteger(count) && count<=256,'invalid member count');
  const members=Array.from({length:count},(_,i)=>Number(compiler.preRAColdControl(13,BigInt(i))));
  assert.equal(BigInt.asUintN(64,compiler.preRAColdControl(13,BigInt(count))),0xffffffffffffffffn);
  return {block:Uint8Array.from(result.block),span,members,
    portable:compiler.preRAColdControl(5),outcome:compiler.preRAColdControl(10)};
}

// The resolver is only for transfers between separately compiled reference
// blocks (and the external exit). It never changes the frame's incoming RIP.
let multiInstalls=0,interiorRuns=0;
function install(moduleBytes,base,children) {
  const memory=new WebAssembly.Memory({initial:32,maximum:32});
  const table=new WebAssembly.Table({element:'anyfunc',initial:4});
  const view=new DataView(memory.buffer);
  const get=p=>view.getBigUint64(Number(p),true);
  const set=(p,v)=>view.setBigUint64(Number(p),BigInt.asUintN(64,BigInt(v)),true);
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
  const run=load(moduleBytes);
  for (const [name,bytes] of Object.entries(children)) {
    if (name==='leaf') table.set(1,load(bytes));
    if (name==='cont') table.set(2,load(bytes));
  }
  return (offset,budget)=>{
  new Uint8Array(memory.buffer).fill(0);
  targets.length=accesses.length=0;
  set(FRAME+24,base+offset);
  set(FRAME+32,0x7777n);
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
  return {state:{status,rip:get(FRAME+24),rax:get(FRAME+32),
    rsp:get(FRAME+32+4*8),budget:remaining,pushed:get(STACK-8),
    top:get(STACK),next:get(STACK+8),accesses:accesses.slice()},targets:targets.slice()};
  };
}

try {
  // A non-root entry may not be treated as the origin of a relative template.
  assert.equal(compiler.preRAColdControl(8,1n),1n);
  assert.equal(compiler.preRAColdControl(15,1n),1n);
  const multi=compile(PC,code,true);
  assert.equal(multi.outcome,9n,'expected a fixed PC in the frame-enabled configuration');
  assert.equal(compiler.preRAColdControl(15,0n),0n);
  console.log('H3_FIXED_MEMBERS',multi.span, multi.members);
  assert.equal(multi.span,code.length,'full same-page byte span required');
  assert(multi.members[0]===0 && multi.members.length>1,'no usable interior entry');
  assert(multi.members.every(x=>[0,Number(LEAF),Number(CONT)].includes(x)),
    'unexpected entry outside the fixture');
  assert(multi.members.includes(Number(LEAF)) || multi.members.includes(Number(CONT)),
    'expected a callable leaf or continuation');
  assert.equal(multi.portable,0n,'multi-entry must not be certified frame-relative');


  // Compile references without frame binding. Keep each independent module.
  assert.equal(compiler.preRAColdControl(8,0n),0n);
  const caller=compile(PC,code,false);
  const leaf=compile(PC+LEAF,code.subarray(Number(LEAF)),false);
  const cont=compile(PC+CONT,code.subarray(Number(CONT),Number(LEAF)),false);
  const splitChildren={leaf:leaf.block,cont:cont.block};
  const multiChildren={}; // Any internal transfer should stay in the module.
  const invoke=install(multi.block,PC,multiChildren);
  ++multiInstalls;
  for (const offset of [0n,LEAF,CONT]) {
    if (!multi.members.includes(Number(offset))) continue;
    for (const budget of [0,1,2,3,4,5,6,7,64]) {
      const split=install(offset===0n?caller.block:offset===LEAF?leaf.block:cont.block,
        PC,splitChildren)(offset,budget);
      const joined=invoke(offset,budget);
      if (offset!==0n) ++interiorRuns;
      console.log('H3_FIXED_CALL',offset,budget,joined.state.rip,joined.state.budget);
      assert.deepEqual(joined.state,split.state,'entry '+offset+' budget '+budget);
      if (budget===64) {
        assert.equal(joined.state.status,0n);
        assert.equal(joined.state.rip,STOP);
        assert.equal(joined.state.budget,offset===0n?58:offset===LEAF?60:62);
        assert.deepEqual(joined.targets,[STOP],'unexpected internal resolver');
      }
    }
  }

  assert.equal(multiInstalls,1);
  console.log('H3_FIXED_ENTRY_OK',JSON.stringify({multiInstalls,interiorRuns}));
  assert(interiorRuns>0);
} finally { compiler.close(); }
