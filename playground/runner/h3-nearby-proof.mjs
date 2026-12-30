// SPDX-License-Identifier: MIT
// CI only: execute the two-read H3 candidate against the unmodified compiler.
// The frame, resolver and page-cache layout match h3-load-fault.mjs.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createSnapshotCompiler} from '../../emit-host/runtime/snapshot-compiler.mjs';
import {createMemoryBlockInstantiator} from '../../emit-host/runtime/snapshot-block.mjs';

const files=process.argv.slice(2);
assert(files.length===0 || files.length===2,'supply both compiler paths or neither');
const [baseFile,trialFile]=files.length ? files :
  ['dist/h3-compiler.wasm','dist/h3-candidate-compiler.wasm'];
// A standalone RET block is conservatively treated as a loop by both
// versions. A forward JRCXZ with two direct exits forces an acyclic CFG.
const acyclic=process.env.ACYCLIC==='1';
const code=Buffer.from('488b0f488b5708'+(acyclic?'e305e9f2ff1f00e9edff2000':'c3'),'hex');
// mov rcx,[rdi]; mov rdx,[rdi+8]; ret
const PC=0x400000n, RETURN=0x600000n;
const FRAME=0x1000, TAIL=0x9000, CACHE=0x10000;
const A=0x40000, STACK=0x70000;
const OLD=0x100000, NEXT=0x102000, SH=0x108000;
const FIRST=0x1111222233334444n, SECOND=0x8877665544332211n;
const RCX_IN=0x111n, RDX_IN=0x222n;
const PAGE=4096, ENTRIES=16384, ENTRY_SIZE=32, CACHE_HEADER=128;
const FAULT_FLAG=1808, FAULT_VECTOR=1810, FAULT_ERROR=1812;
const FAULT_ADDRESS=4144, ACCESS_PC=4160, COMPLETED=4168;
const MISS=0x57465801n;
const opts={multiblock:true,tailChaining:true,hoistFastMem:true,inlineTlb:true,
  mem32Table32:true,branchPage:false};

function compile(file) {
  const compiler=createSnapshotCompiler(new WebAssembly.Module(readFileSync(file)),{
    dispatch:true,memoryProvider:'external',externalProfile:'general',
    collectMarkers:false,mem32Table32:true,
  });
  try {
    const result=compiler.compile(PC,code,32,32,opts);
    assert(result.block instanceof Uint8Array && WebAssembly.validate(result.block),
      'valid ordinary Wasm block required');
    console.log('H3_NEARBY_BUILD', JSON.stringify({acyclic,file,decoded:result.telemetry.decoded,
      blocks:result.telemetry.blocks,bytes:result.block.length,span:compiler.getLastDecodedBytes(),
      emitted:file===trialFile?Number(compiler.preRAColdControl(21,0n)):null}));
    if (acyclic) assert.ok(result.telemetry.blocks>=2 && result.telemetry.decoded>=4,'acyclic control flow');
    else assert.equal(result.telemetry.decoded,3,'both loads and ret must decode');
    assert.equal(compiler.getLastDecodedBytes(),code.length,'complete input span');
    assert.equal(compiler.getUsedBranchPage(),0n,'no second code page');
    return Uint8Array.from(result.block);
  } finally { compiler.close(); }
}

function execute(block,mode) {
  const memory=new WebAssembly.Memory({initial:32,maximum:32});
  const table=new WebAssembly.Table({element:'anyfunc',initial:4});
  const v=new DataView(memory.buffer);
  const get64=p=>v.getBigUint64(p,true);
  const set64=(p,x)=>v.setBigUint64(p,BigInt.asUintN(64,BigInt(x)),true);
  const mappings=new Map([[A,OLD],[A+PAGE,NEXT],[STACK,SH]]);
  const events=[],targets=[];
  const base=A+(mode.startsWith('cross-') ? PAGE-12 :
    mode.startsWith('next-') ? PAGE-8 : 0);
  function slot(page) {
    const n=page/PAGE;
    return CACHE+CACHE_HEADER+((n^(n>>>14))&(ENTRIES-1))*ENTRY_SIZE;
  }
  function install(page) {
    const host=mappings.get(page);
    assert(Number.isSafeInteger(host) && host%PAGE===0,'mapped page required');
    const p=slot(page);
    set64(p,page);
    set64(p+8,host);
    v.setUint32(p+16,1,true);
    v.setUint32(p+20,1,true);
    set64(p+24,BigInt(host)-BigInt(page));
  }
  function writeGuest(address,value) {
    for(let i=0;i<8;i++) {
      const a=address+i, page=a-a%PAGE, host=mappings.get(page);
      assert.notEqual(host,undefined,'fixture write requires a mapped page');
      v.setUint8(host+a%PAGE,Number((value>>BigInt(8*i))&255n));
    }
  }
  function fault(address) {
    v.setUint8(FRAME+FAULT_FLAG,1);
    v.setUint8(FRAME+FAULT_VECTOR,14);
    v.setUint16(FRAME+FAULT_ERROR,4,true); // user read, not present
    set64(FRAME+FAULT_ADDRESS,address);
    return 0n;
  }
  const runtime={
    __indirect_function_table:table,
    WafexResolveTailTarget(frame) {
      assert.equal(Number(frame),FRAME);
      targets.push(get64(FRAME+24));
      return 0n;
    },
    WafexMemoryStore() {assert.fail('unexpected store');},
    WafexMemoryLoadVector() {assert.fail('unexpected vector read');},
    WafexMemoryStoreVector() {assert.fail('unexpected vector store');},
    WafexMemoryLoad(address,frame,width) {
      assert.equal(Number(frame),FRAME);
      assert.equal(width,8);
      const a=Number(address);
      events.push({address:a,pc:get64(FRAME+ACCESS_PC),
        completed:v.getUint32(FRAME+COMPLETED,true)});
      // Resolve every fragment before reading any bytes.
      const first=a-a%PAGE, last=(a+width-1)-(a+width-1)%PAGE;
      for(const page of first===last ? [first] : [first,last]) {
        if(!mappings.has(page)) return fault(page===first ? a : page);
        install(page);
      }
      let result=0n;
      for(let i=0;i<width;i++) {
        const p=a+i, page=p-p%PAGE;
        result|=BigInt(v.getUint8(mappings.get(page)+p%PAGE))<<BigInt(8*i);
      }
      return result;
    },
  };
  writeGuest(base,FIRST);
  writeGuest(base+8,SECOND);
  writeGuest(STACK,RETURN);
  if(mode.endsWith('-fault')) mappings.delete(A+PAGE);
  install(A);
  install(STACK);
  if(mode==='next-ok') install(A+PAGE);
  set64(FRAME+24,PC);
  set64(FRAME+32+1*8,RCX_IN);
  set64(FRAME+32+2*8,RDX_IN);
  set64(FRAME+32+4*8,STACK);
  set64(FRAME+32+7*8,base);
  set64(FRAME+3256,CACHE);
  set64(FRAME+3264,(1n<<32n)|1n);
  set64(FRAME+3344,TAIL);
  set64(TAIL,1n);
  v.setUint32(FRAME+4112,64,true);
  const instantiate=createMemoryBlockInstantiator(memory,runtime,{
    general:true,tailChaining:true,hoistFastMem:true,mem32Table32:true,
  });
  const run=instantiate(new WebAssembly.Module(block)).exports.run;
  const status=run(BigInt(FRAME));
  const state={
    status,rip:get64(FRAME+24),rcx:get64(FRAME+40),rdx:get64(FRAME+48),
    rsp:get64(FRAME+64),budget:v.getUint32(FRAME+4112,true),
    fault:v.getUint8(FRAME+FAULT_FLAG),faultAddress:get64(FRAME+FAULT_ADDRESS),
    vector:v.getUint8(FRAME+FAULT_VECTOR),error:v.getUint16(FRAME+FAULT_ERROR,true),
  };
  const secondEvents=events.filter(e=>e.address===base+8);
  assert(!events.some(e=>e.address===base),'first load should hit its mapped page');
  if(mode.startsWith('cross-') || mode==='next-fault') {
    assert.equal(secondEvents.length,1,'second load must resolve once');
    assert.equal(secondEvents[0].pc,PC+3n,'second load slow PC');
    assert.equal(secondEvents[0].completed,1,'first instruction completed');
  } else {
    assert.equal(secondEvents.length,0,'mapped second load should hit');
  }
  if(mode.endsWith('-fault')) {
    assert.deepEqual(targets,[],'ret must not run after fault');
    assert.equal(v.getUint32(FRAME+COMPLETED,true),1,'fault prefix budget');
  } else {
    if (acyclic) assert.ok(targets.every(t=>t===RETURN),'unexpected branch target');
    else assert.deepEqual(targets,[RETURN],'ret must use the actual stack target');
  }
  return state;
}

function expect(s,mode) {
  if(mode.endsWith('-fault')) {
    assert.equal(s.status,MISS);
    assert.equal(s.rip,PC+3n,'faulting second load RIP');
    assert.equal(s.fault,1);
    assert.equal(s.vector,14);
    assert.equal(s.error,4);
    assert.equal(s.faultAddress,BigInt(A+PAGE));
    assert.equal(s.rcx,FIRST,'first load must already be committed');
    assert.equal(s.rdx,RDX_IN,'faulting load must not commit');
    assert.equal(s.rsp,BigInt(STACK),'ret must not commit');
    // The block budget is charged on exit; the fault prefix is reported separately.
    assert.equal(s.budget,64,'fault must not charge the entire block');
  } else {
    assert.equal(s.status,0n);
    assert.equal(s.fault,0);
    assert.equal(s.rip,RETURN);
    assert.equal(s.rcx,FIRST);
    assert.equal(s.rdx,SECOND,'second load includes both page fragments if needed');
    assert.equal(s.rsp,BigInt(acyclic ? STACK : STACK+8));
    assert.equal(s.budget,acyclic ? 60 : 61,'charge only retired instructions');
  }
}

// EmitSpanLoad uses i64.load align=0, offset=8 for the second fast-arm read.
// This is a bytecode witness in addition to the behavioral comparison below.
function spanLoadWitness(block) {
  const b=Buffer.from(block), sig=Buffer.from([0x29,0x00,0x08]);
  let count=0;
  for(let i=b.indexOf(sig);i!==-1;i=b.indexOf(sig,i+sig.length)) count++;
  return count;
}

const base=compile(baseFile), trial=compile(trialFile);

const baseWitness=spanLoadWitness(base), trialWitness=spanLoadWitness(trial);

const digest=b=>createHash('sha256').update(b).digest('hex');
console.log('H3_NEARBY_CODE',JSON.stringify({baseBytes:base.length,trialBytes:trial.length,
  baseSha:digest(base),trialSha:digest(trial),baseWitness,trialWitness}));
for(const mode of ['warm','next-ok','next-fault','cross-ok','cross-fault']) {
  const ref=execute(base,mode), got=execute(trial,mode);
  expect(ref,mode);
  expect(got,mode);
  assert.deepEqual(got,ref,mode+' architectural state and budget');
  console.log('H3_NEARBY_CASE',mode,JSON.stringify(got,(_,x)=>
    typeof x==='bigint' ? '0x'+x.toString(16) : x));
}
if (acyclic) {
  assert.notDeepEqual(trial,base,'new acyclic path must change generated code');
  assert(trialWitness>baseWitness,'new offset-8 span load required');
} else {
  assert.deepEqual(trial,base,'standalone original must remain identical');
}
console.log('H3_NEARBY_PROOF_OK', {acyclic});
