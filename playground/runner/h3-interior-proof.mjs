// SPDX-License-Identifier: MIT
// CI, from playground after staging the candidate compiler and emit-host:
//   node runner/h3-interior-proof.mjs
// Exercise real callable entries, not merely decoded instruction boundaries.
// Each fixture installs one module once; all entries use that same instance.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createSnapshotCompiler} from '../../emit-host/runtime/snapshot-compiler.mjs';
import {createMemoryBlockInstantiator} from '../../emit-host/runtime/snapshot-block.mjs';

const PC=0x400000n, EXIT=0x600000n;
const FRAME=0x1000, EPOCH=0x8000, TAIL=0x9000;
const options={multiblock:true,tailChaining:true,mem32Table32:true,branchPage:false};
const json=v=>JSON.stringify(v,(_,x)=>typeof x==='bigint' ? '0x'+x.toString(16) : x);

function program(hex) {
  const prefix=Buffer.from(hex,'hex');
  const code=Buffer.concat([prefix,Buffer.from([0xe9,0,0,0,0])]);
  code.writeInt32LE(Number(EXIT-(PC+BigInt(code.length))),prefix.length+1);
  return code;
}

// Independent, deliberately small reference for the instructions in the two
// fixtures. The trace counts executed guest instructions, including loop trips.
// Only selected entry offsets (none needing incoming flags) are tested.
function reference(code,start,rax,rcx) {
  let pc=PC+BigInt(start), zf=false;
  const trace=[{pc,rax,rcx,executed:0}];
  for (let n=1;n<=100 && pc!==EXIT;n++) {
    const off=Number(pc-PC);
    assert(Number.isSafeInteger(off) && off>=0 && off<code.length,'reference PC');
    const op=code[off];
    if (op===0xb8 || op===0xb9) {
      const imm=BigInt(code.readUInt32LE(off+1));
      if (op===0xb8) rax=imm; else rcx=imm;
      pc+=5n;
    } else if (op===0x85 && code[off+1]===0xc9) {
      zf=(rcx & 0xffffffffn)===0n;
      pc+=2n;
    } else if (op===0x83 && code[off+1]===0xc0) {
      rax=BigInt.asUintN(32,rax+BigInt(code.readInt8(off+2)));
      zf=rax===0n;
      pc+=3n;
    } else if (op===0xff && code[off+1]===0xc9) {
      rcx=BigInt.asUintN(32,rcx-1n);
      zf=rcx===0n;
      pc+=2n;
    } else if (op===0x74 || op===0x75 || op===0xeb) {
      const taken=op===0xeb || (op===0x74 ? zf : !zf);
      pc+=2n+BigInt(taken ? code.readInt8(off+1) : 0);
    } else if (op===0xe9) {
      pc+=5n+BigInt(code.readInt32LE(off+1));
    } else {
      throw new Error('unsupported reference opcode at '+off);
    }
    trace.push({pc,rax,rcx,executed:n});
  }
  assert.equal(pc,EXIT,'reference must terminate at the external target');
  return trace;
}

function install(block) {
  const memory=new WebAssembly.Memory({initial:32,maximum:32});
  const table=new WebAssembly.Table({element:'anyfunc',initial:4});
  const view=new DataView(memory.buffer);
  const get64=p=>view.getBigUint64(p,true);
  const set64=(p,v)=>view.setBigUint64(p,BigInt.asUintN(64,v),true);
  let targets=[];
  const runtime={
    __indirect_function_table:table,
    WafexResolveTailTarget(frame) {
      assert.equal(Number(frame),FRAME);
      targets.push(get64(FRAME+24));
      return 0n;
    },
    WafexMemoryStore() { throw new Error('unexpected guest store'); },
    WafexMemoryLoad() { throw new Error('unexpected guest load'); },
  };
  const instantiate=createMemoryBlockInstantiator(memory,runtime,
    {general:true,tailChaining:true,mem32Table32:true});
  const run=instantiate(new WebAssembly.Module(block)).exports.run;
  return (offset,rax,rcx,budget)=>{
    targets=[];
    set64(FRAME+24,PC+BigInt(offset));
    set64(FRAME+32,rax);
    set64(FRAME+40,rcx);
    set64(FRAME+1920,BigInt(EPOCH));
    set64(FRAME+3344,BigInt(TAIL));
    set64(EPOCH,1n);
    set64(TAIL,1n);
    view.setUint32(FRAME+4112,budget,true);
    const status=run(BigInt(FRAME));
    return {status,pc:get64(FRAME+24),rax:get64(FRAME+32),rcx:get64(FRAME+40),
      remaining:view.getUint32(FRAME+4112,true),targets};
  };
}

const fixtures=[
  // mov eax,17; mov ecx,3; test ecx,ecx; jz done;
  // loop: add eax,7; dec ecx; jnz loop; done: add eax,5; jmp exit
  {name:'backedge',code:program('b811000000b90300000085c9740783c007ffc975f983c005'),
    entries:new Map([[14,[100n,3n]],[21,[100n,0n]]]),roots:[[0x7777n,0x111n]]},
  // test ecx,ecx; jz taken; add eax,7; jmp join;
  // taken: add eax,3; join: add eax,5; jmp exit
  {name:'diamond',code:program('85c9740583c007eb0383c00383c005'),
    entries:new Map([[4,[100n,1n]],[9,[100n,0n]],[12,[100n,0n]]]),
    roots:[[100n,0n],[100n,1n]]},
];

const compiler=createSnapshotCompiler(
  new WebAssembly.Module(readFileSync('dist/h3-candidate-compiler.wasm')),
  {dispatch:true,memoryProvider:'external',externalProfile:'general',
    collectMarkers:false,mem32Table32:true});
let installed=0, interiorRuns=0, noMember=0;
try {
  assert.equal(compiler.preRAColdControl(14,0n),0x524d0001n,'region members capability');
  // Fixed PC only. A frame-relative code template binds its base from RIP.
  for (const {name,code,entries,roots} of fixtures) {
    const result=compiler.compile(PC,code,64,32,options);
    assert(result.block instanceof Uint8Array && WebAssembly.validate(result.block),'valid JIT');
    assert.equal(compiler.getUsedBranchPage(),0n,'no second-page dependency');
    const span=compiler.getLastDecodedBytes();
    assert(Number.isSafeInteger(span) && span>0 && span<=code.length,'decoded span');
    assert(Number.isSafeInteger(result.telemetry.decoded) &&
      result.telemetry.decoded>0 && result.telemetry.decoded<=64,'decoded count');
    const count=compiler.preRAColdControl(12,0n);
    assert(count>=0n && count<=256n,'member count');
    const offsets=[];
    for (let i=0n;i<count;i++) {
      const offset=Number(compiler.preRAColdControl(13,i));
      assert(Number.isSafeInteger(offset) && offset>=0 && offset<span &&
        (!offsets.length || offset>offsets[offsets.length-1]),'member offset');
      offsets.push(offset);
    }
    assert.equal(BigInt.asUintN(64,compiler.preRAColdControl(13,count)),
      0xffffffffffffffffn,'out of range member');
    if (offsets.length) assert.equal(offsets[0],0,'root member');
    const usable=offsets.filter(offset=>offset!==0 && entries.has(offset));
    console.log('H3_INTERIOR_MEMBERS '+json({name,span,decoded:result.telemetry.decoded,
      offsets,usable,untested:offsets.filter(offset=>offset!==0 && !entries.has(offset))}));
    if (!usable.length) {
      noMember++;
      console.log('H3_INTERIOR_NO_LEGAL_MEMBER '+json({name,offsets}));
      continue;
    }
    const invoke=install(result.block);
    installed++;
    const cases=[...roots.map(([rax,rcx])=>({offset:0,rax,rcx})),
      ...usable.map(offset=>({offset,rax:entries.get(offset)[0],rcx:entries.get(offset)[1]}))];
    for (const {offset,rax,rcx} of cases) {
      const trace=reference(code,offset,rax,rcx);
      // Budget is the actual frame field. Compare its debit to the independent
      // trace at the returned PC and register state, including partial runs.
      for (const budget of [2,4,7,12,64]) {
        const got=invoke(offset,rax,rcx,budget);
        assert.equal(got.status,0n,'normal exit or budget yield');
        assert(got.remaining<=budget,'budget cannot increase');
        const executed=budget-got.remaining;
        const at=trace.find(t=>t.executed===executed && t.pc===got.pc &&
          t.rax===got.rax && t.rcx===got.rcx);
        assert(at,'registers, PC and actual budget debit must match the guest trace: '+json(got));
        assert.deepEqual(got.targets,got.pc===EXIT ? [EXIT] : [],'real resolver calls');
        if (budget===64) {
          assert.equal(got.pc,EXIT,'full run must exit');
          assert.equal(executed,trace[trace.length-1].executed,'full instruction count');
        }
        if (offset!==0) interiorRuns++;
        console.log('H3_INTERIOR_RUN '+json({name,offset,budget,executed,
          remaining:got.remaining,pc:got.pc,rax:got.rax,rcx:got.rcx}));
      }
    }
  }
  console.log('H3_INTERIOR_SUMMARY '+json({installed,interiorRuns,noMember}));
  assert(interiorRuns>0,'no legal nonzero callable entry was exercised');
  console.log('H3_INTERIOR_PROOF_OK');
} finally {
  compiler.close();
}
