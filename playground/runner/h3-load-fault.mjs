// SPDX-License-Identifier: MIT
// Run after staging the paired T32 compiler artifacts and emit-host runtime:
//   node runner/h3-load-fault.mjs [baseline.wasm candidate.wasm]
// Uses the real compiler and block ABI. Guest pages are deliberately mapped to
// different offsets in the imported memory; the slow callback is the only place
// that changes grants, just as a return from the real resolver can do.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createSnapshotCompiler} from '../../emit-host/runtime/snapshot-compiler.mjs';
import {createMemoryBlockInstantiator} from '../../emit-host/runtime/snapshot-block.mjs';

const files=process.argv.slice(2);
assert(files.length===0 || files.length===2, 'supply both compiler paths or neither');
const [baseFile,trialFile]=files.length ? files :
  ['dist/h3-compiler.wasm','dist/h3-candidate-compiler.wasm'];
const code=Buffer.from('488b0f488b16488b4710c3','hex');
// mov rcx,[rdi]; mov rdx,[rsi]; mov rax,[rdi+16]; ret
const PC=0x400000n, RETURN=0x600000n;
const FRAME=0x1000, TAIL=0x9000, CACHE=0x10000;
const A=0x40000, B=0x50000, STACK=0x70000;
const OLD=0x100000, NEW=0x102000, BH=0x104000, BN=0x106000, SH=0x108000;
const A0=0x1111222233334444n, A16=0xaaaabbbbccccddddn;
const NEW16=0x8877665544332211n, BVAL=0x2233445566778899n;
const INIT_RAX=0x123456789abcdef0n;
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
    assert.equal(result.telemetry.decoded,4,'must decode all three loads and ret');
    assert.equal(compiler.getLastDecodedBytes(),code.length,'complete input span');
    assert.equal(compiler.getUsedBranchPage(),0n,'no second code page');
    return Uint8Array.from(result.block);
  } finally { compiler.close(); }
}

function execute(block,mode) {
  const memory=new WebAssembly.Memory({initial:32,maximum:32});
  const table=new WebAssembly.Table({element:'anyfunc',initial:4});
  const v=new DataView(memory.buffer);
  const get64=p=>v.getBigUint64(Number(p),true);
  const set64=(p,x)=>v.setBigUint64(Number(p),BigInt.asUintN(64,BigInt(x)),true);
  const mappings=new Map([[A,OLD],[B,BH],[B+PAGE,BN],[STACK,SH]]);
  const events=[],targets=[];
  let changed=false, epoch=1;
  const bAddr=mode.startsWith('cross') ? B+PAGE-3 : B;
  function slot(page) {
    const n=page/PAGE;
    return CACHE+CACHE_HEADER+((n^(n>>>14))&(ENTRIES-1))*ENTRY_SIZE;
  }
  function install(page) {
    const host=mappings.get(page);
    assert(Number.isSafeInteger(host) && host%PAGE===0);
    const p=slot(page);
    set64(p,page);
    set64(p+8,host);
    v.setUint32(p+16,1,true);       // read permission only
    v.setUint32(p+20,epoch,true);
    set64(p+24,BigInt(host)-BigInt(page)); // HostDelta
  }
  function guestWrite(address,value) {
    for(let i=0;i<8;i++) {
      const a=address+i, page=a-a%PAGE, host=mappings.get(page);
      assert.notEqual(host,undefined,'fixture write requires a mapped page');
      v.setUint8(host+a%PAGE,Number((value>>BigInt(8*i))&255n));
    }
  }
  function invalidateA() {
    assert(!changed);
    changed=true;
    epoch++;
    // Invalidate every old table entry and update the frame's sequence tag.
    // The old backing stays allocated and retains its old value.
    new Uint8Array(memory.buffer).fill(0,CACHE,CACHE+CACHE_HEADER+ENTRIES*ENTRY_SIZE);
    set64(FRAME+3264,(BigInt(epoch)<<32n)|1n);
    if(mode==='revoke-fault') mappings.delete(A);
    else mappings.set(A,NEW);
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
    WafexMemoryStore() {assert.fail("Unexpected store");},
    WafexMemoryLoadVector() {assert.fail("Unexpected vector read");},
    WafexMemoryStoreVector() {assert.fail("Unexpected vector store");},
    WafexMemoryLoad(address,frame,width) {
      assert.equal(Number(frame),FRAME);
      assert.equal(width,8);
      const a=Number(address);
      events.push({address:a,pc:get64(FRAME+ACCESS_PC),completed:v.getUint32(FRAME+COMPLETED,true)});
      if ((mode==='revoke-remap' || mode==='revoke-fault') && a===bAddr && !changed)
        invalidateA();
      // Like the real provider, resolve both fragments before reading either.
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
  guestWrite(A,A0);
  guestWrite(A+16,A16);
  set64(NEW+16,NEW16);
  guestWrite(bAddr,BVAL);
  guestWrite(STACK,RETURN);
  if(mode==='cross-fault') mappings.delete(B+PAGE);
  if(mode==='deny-b') mappings.delete(B);
  install(A);
  install(STACK);
  if(mode==='warm') install(B);
  if(mode.startsWith('cross')) install(B); // width crosses even with a first-page hit
  set64(FRAME+24,PC);
  set64(FRAME+32,INIT_RAX);
  set64(FRAME+32+1*8,0x111n); // RCX
  set64(FRAME+32+2*8,0x222n); // RDX
  set64(FRAME+32+4*8,STACK);
  set64(FRAME+32+6*8,bAddr);
  set64(FRAME+32+7*8,A);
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
    status,rip:get64(FRAME+24),rax:get64(FRAME+32),rcx:get64(FRAME+40),
    rdx:get64(FRAME+48),rsp:get64(FRAME+64),budget:v.getUint32(FRAME+4112,true),
    fault:v.getUint8(FRAME+FAULT_FLAG),
    faultAddress:get64(FRAME+FAULT_ADDRESS),
    vector:v.getUint8(FRAME+FAULT_VECTOR),error:v.getUint16(FRAME+FAULT_ERROR,true),
  };
  if(mode.startsWith('revoke')) {
    assert(changed,'second load must actually take the slow path and change the grant');
    assert(events.some(e=>e.address===bAddr && e.pc===PC+3n),'second load slow PC');
  }
  if(mode.startsWith('cross') || mode==='deny-b')
    assert(events.some(e=>e.address===bAddr && e.pc===PC+3n),'second load slow PC');
  if(mode==='warm')
    assert(!events.some(e=>[A,bAddr,A+16].includes(e.address)),'warm data must hit');
  if(state.fault) {
    assert.deepEqual(targets,[],'fault must not reach the return');
    const last=events.at(-1);
    assert(last,'fault must come from the real slow callback');
    assert.equal(last.pc,state.rip,'faulting instruction PC');
  } else {
    assert.deepEqual(targets,[RETURN],'ret must use the actual stack target');
  }
  return state;
}

function expect(s,mode) {
  if(mode==='revoke-fault' || mode==='cross-fault' || mode==='deny-b') {
    const third=mode==='revoke-fault';
    assert.equal(s.status,MISS);
    assert.equal(s.rip,PC+(third ? 6n : 3n));
    assert.equal(s.fault,1);
    assert.equal(s.vector,14);
    assert.equal(s.error,4);
    assert.equal(s.faultAddress,BigInt(third ? A+16 : mode==='cross-fault' ? B+PAGE : B));
    assert.equal(s.rcx,A0,'first load committed');
    assert.equal(s.rdx,third ? BVAL : 0x222n,'second load commits only on success');
    assert.equal(s.rax,INIT_RAX,'faulting load must not commit');
    assert.equal(s.rsp,BigInt(STACK),'ret must not run');
  } else {
    assert.equal(s.status,0n);
    assert.equal(s.fault,0);
    assert.equal(s.rip,RETURN);
    assert.equal(s.rcx,A0);
    assert.equal(s.rdx,BVAL);
    assert.equal(s.rax,mode==='revoke-remap' ? NEW16 : A16);
    assert.equal(s.rsp,BigInt(STACK+8));
    assert.equal(s.budget,60);
  }
}

const base=compile(baseFile), trial=compile(trialFile);
assert.notDeepEqual(trial,base,'T32 candidate must emit different block bytes');
const digest=b=>createHash('sha256').update(b).digest('hex');
console.log('H3_LOAD_CODE',JSON.stringify({baseBytes:base.length,trialBytes:trial.length,
  baseSha:digest(base),trialSha:digest(trial)}));
for(const mode of ['warm','revoke-remap','revoke-fault','deny-b','cross-ok','cross-fault']) {
  const ref=execute(base,mode), got=execute(trial,mode);
  expect(ref,mode);
  expect(got,mode);
  assert.deepEqual(got,ref,mode+' architectural state and budget');
  console.log('H3_LOAD_CASE',mode,JSON.stringify(got,(_,x)=>typeof x==='bigint' ? '0x'+x.toString(16) : x));
}
console.log('H3_LOAD_FAULT_OK');
