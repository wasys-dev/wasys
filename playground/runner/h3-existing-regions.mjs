// SPDX-License-Identifier: MIT
// CI: copy to playground/runner/h3-existing-regions.mjs. After the H3
// artifacts and emit-host have been staged, run from playground:
//   node runner/h3-existing-regions.mjs
//
// Compare the candidate's same-page multi-region lowering with three
// independently compiled blocks, including real #PF and post-store SMC
// protocol signals. A second compiler exercises frame-relative relocation.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createSnapshotCompiler} from '../../emit-host/runtime/snapshot-compiler.mjs';
import {createMemoryBlockInstantiator} from '../../emit-host/runtime/snapshot-block.mjs';

const code=Buffer.from(
  '8d0500000000' +        // lea eax,[rip+0]
  'e80d000000' +          // call entry+24
  '4883c007c3' +          // continuation: add rax,7; ret
  '90'.repeat(8) +        // unexecuted gap, included in the snapshot
  '4883c003c3', 'hex');   // leaf: add rax,3; ret
const PC=0x400000n, LEAF=24n, CONT=11n, SENTINEL=0x600000n;
const FRAME=0x1000, EPOCH=0x8000, TAIL=0x9000, STACK=0x7000;
assert.equal(code.length,29);

const wasm=new WebAssembly.Module(readFileSync('dist/h3-candidate-compiler.wasm'));
const open=()=>createSnapshotCompiler(wasm,{dispatch:true,memoryProvider:'external',
  externalProfile:'general',collectMarkers:false,mem32Table32:true});
const compiler=open(), frameCompiler=open();

function compile(pc,bytes,multi,branchPage,which=compiler) {
  const result=which.compile(pc,bytes,multi ? 64 : 32,32,{
    multiblock:multi,tailChaining:true,mem32Table32:true,branchPage});
  assert(result.block instanceof Uint8Array,'ordinary JIT result required');
  assert(WebAssembly.validate(result.block),'invalid ordinary Wasm');
  // The multi-region path requires branchPage permission even for this
  // entirely same-page fixture. It must not use or request a second page.
  assert.equal(which.getUsedBranchPage(),0n,'unexpected second-page dependency');
  const span=which.getLastDecodedBytes(), decoded=result.telemetry.decoded;
  assert(Number.isSafeInteger(span) && span>0 && span<=bytes.length,'invalid decoded span');
  assert(Number.isSafeInteger(decoded) && decoded>0 && decoded<=64,'invalid instruction count');
  return {block:Uint8Array.from(result.block),span,decoded,portable:which.preRAColdControl(5)};
}

function execute(root,children,{budget=64,revoke='',smcPush=false,pfPush=false,
    pc=PC,leaf=pc+LEAF,cont=pc+CONT}={}) {
  const memory=new WebAssembly.Memory({initial:32,maximum:32});
  const table=new WebAssembly.Table({element:'anyfunc',initial:4});
  const view=new DataView(memory.buffer);
  const get64=p=>view.getBigUint64(Number(p),true);
  const set64=(p,v)=>view.setBigUint64(Number(p),BigInt.asUintN(64,BigInt(v)),true);
  const targets=[], accesses=[];
  let revoked=false, smc=null, pf=null;
  assert(!(pfPush && (smcPush || revoke)),'one fault per execution');
  function invalidate(where) {
    if (revoke===where && !revoked) { set64(EPOCH,2n); revoked=true; }
  }
  function armPostStoreSmc(address) {
    assert(!revoked && !revoke,'one revocation per execution');
    // SnapshotFrame.h / ExternalGuestMemory.cpp: a present==2 write grant
    // arms this non-faulting signal before the store commits. The generated
    // store check observes it after WafexMemoryStore returns.
    smc={accessPC:get64(FRAME+4160),completed:view.getUint32(FRAME+4168,true)};
    view.setUint32(FRAME+1808,0,true); // flag, signal, trap number, si_code
    view.setUint8(FRAME+1808,1);       // FaultToTopAndGeneratedException
    view.setUint8(FRAME+1811,0x53);   // SnapshotSmcSiCode
    view.setUint16(FRAME+1812,0x5802,true); // SnapshotSmcRedispatch
    set64(FRAME+4144,address);        // WasmMemoryFaultAddress
    set64(EPOCH,2n);                 // model code invalidation as well
    revoked=true;
  }
  const runtime={
    __indirect_function_table:table,
    WafexResolveTailTarget(frame) {
      assert.equal(Number(frame),FRAME);
      const rip=get64(FRAME+24);
      targets.push(rip);
      // Model a resolver that refuses a revoked target. Intra-module calls
      // need not enter this resolver; record their actual behavior below.
      if (get64(EPOCH)!==1n) return 0n;
      if (children.length && rip===leaf) return 1n;
      if (children.length && rip===cont) return 2n;
      return 0n;
    },
    WafexMemoryStore(address,value,frame,width) {
      assert.equal(Number(frame),FRAME);
      assert.equal(width,8);
      assert.equal(Number(address),STACK-8);
      if (pfPush) {
        // Resolve failed before the write: an ordinary #PF, not SMC.
        pf={accessPC:get64(FRAME+4160),completed:view.getUint32(FRAME+4168,true),
          address:BigInt(address),value:BigInt(value)};
        view.setUint32(FRAME+1808,0,true);
        view.setUint8(FRAME+1808,1);  // FaultToTopAndGeneratedException
        view.setUint8(FRAME+1810,14); // TrapNo = #PF
        view.setUint16(FRAME+1812,6,true); // user write, nonpresent
        set64(FRAME+4144,address);
        return;
      }
      set64(address,value);
      accesses.push(['store',BigInt(address),BigInt(value)]);
      if (smcPush) armPostStoreSmc(address);
      else invalidate('push');
    },
    WafexMemoryLoad(address,frame,width) {
      assert.equal(Number(frame),FRAME);
      assert.equal(width,8);
      assert([STACK-8,STACK].includes(Number(address)),'unexpected stack load');
      const value=get64(address);
      accesses.push(['load',BigInt(address),value]);
      if (Number(address)===STACK-8) invalidate('pop');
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
  set64(FRAME+24,pc);             // State.rip
  set64(FRAME+32,0x7777n);        // RAX
  set64(FRAME+32+4*8,STACK);     // RSP
  set64(FRAME+1920,EPOCH);       // epoch pointer
  set64(FRAME+3344,TAIL);        // local tail cache pointer
  set64(EPOCH,1n);
  set64(TAIL,1n);
  set64(STACK,SENTINEL);
  view.setUint32(FRAME+4112,budget,true);
  const status=run(BigInt(FRAME));
  const remaining=view.getUint32(FRAME+4112,true);
  assert(remaining<=budget,'budget increased');
  assert.equal(revoked,!!revoke || smcPush,'requested revocation must reach its memory helper');
  if (smc) Object.assign(smc,{flag:view.getUint8(FRAME+1808),signal:view.getUint8(FRAME+1809),
    trap:view.getUint8(FRAME+1810),siCode:view.getUint8(FRAME+1811),
    errCode:view.getUint16(FRAME+1812,true),address:get64(FRAME+4144),
    completedAfter:view.getUint32(FRAME+4168,true)});
  if (pf) Object.assign(pf,{flag:view.getUint8(FRAME+1808),signal:view.getUint8(FRAME+1809),
    trap:view.getUint8(FRAME+1810),siCode:view.getUint8(FRAME+1811),
    errCode:view.getUint16(FRAME+1812,true),faultAddress:get64(FRAME+4144),
    completedAfter:view.getUint32(FRAME+4168,true)});
  return {status,rip:get64(FRAME+24),rax:get64(FRAME+32),
    rsp:get64(FRAME+32+4*8),budget:remaining,pushed:get64(STACK-8),top:get64(STACK),
    targets,accesses,revoked,...(smc ? {smc} : {}),...(pf ? {pf} : {})};
}
function state({targets,...rest}) { return rest; }
function report(label,result,{pc=PC,leaf=pc+LEAF,cont=pc+CONT}={}) {
  const internal=result.targets.filter(target=>target===leaf || target===cont).length;
  console.log(label,JSON.stringify({...result,resolves:result.targets.length,
    internalResolves:internal,externalResolves:result.targets.length-internal},
    (_,v)=>typeof v==='bigint' ? '0x'+v.toString(16) : v));
}

try {
  // Use the ordinary H3 single-page request without a branch-page grant.
  // getUsedBranchPage above verifies that no second page was actually used.
  const multi=compile(PC,code,true,false);
  const caller=compile(PC,code,false,false);
  const leaf=compile(PC+LEAF,code.subarray(Number(LEAF)),false,false);
  const cont=compile(PC+CONT,code.subarray(Number(CONT),16),false,false);
  assert.equal(multi.decoded,6,'expected existing 6-instruction multi');
  assert.equal(multi.span,29,'expected full same-page byte span');
  assert.deepEqual([caller.decoded,leaf.decoded,cont.decoded],[2,2,2]);
  assert.deepEqual([caller.span,leaf.span,cont.span],[11,5,5]);

  const split=execute(caller,[leaf,cont]);
  const merged=execute(multi,[]);
  report('H3_EXISTING_SPLIT',split);
  report('H3_EXISTING_MULTI',merged);
  assert.deepEqual(split.targets,[PC+LEAF,PC+CONT,SENTINEL],
    'split blocks must use the real resolver at each transfer');
  assert.deepEqual(merged.targets,[SENTINEL],
    'same-page multi must use its internal transfers');
  assert.deepEqual(state(merged),state(split),'multi and split architectural effects');
  assert.equal(merged.status,0n);
  assert.equal(merged.rip,SENTINEL);
  assert.equal(merged.rax,PC+16n);
  assert.equal(merged.rsp,BigInt(STACK+8));
  assert.equal(merged.pushed,PC+CONT);
  assert.equal(merged.top,SENTINEL);
  assert.equal(merged.budget,58);

  // Check exact block boundaries as well as a budget with one spare unit.
  for (const budget of [2,4,6,7]) {
    const a=execute(caller,[leaf,cont],{budget});
    const b=execute(multi,[],{budget});
    report('H3_EXISTING_SPLIT_BUDGET_'+budget,a);
    report('H3_EXISTING_MULTI_BUDGET_'+budget,b);
    assert.deepEqual(state(b),state(a),'architectural budget boundary '+budget);
  }

  // An epoch change during a helper is observable here, but the original
  // multi path may omit checks between internal regions. Record both results
  // without assuming a check or claiming that revocation stops at a boundary.
  for (const revoke of ['push','pop']) {
    const a=execute(caller,[leaf,cont],{revoke});
    const b=execute(multi,[],{revoke});
    report('H3_EXISTING_SPLIT_REVOKE_'+revoke,a);
    report('H3_EXISTING_MULTI_REVOKE_'+revoke,b);
  }
  // Unlike the epoch-only probes above, this is the snapshot runtime's
  // post-store SMC protocol. The return address has already been written;
  // redispatch must resume at the callee with the stack pointer committed,
  // without executing the callee or pushing the return address again.
  const smcSplit=execute(caller,[leaf,cont],{smcPush:true});
  const smcMulti=execute(multi,[],{smcPush:true});
  report('H3_EXISTING_SPLIT_SMC_PUSH',smcSplit);
  report('H3_EXISTING_MULTI_SMC_PUSH',smcMulti);
  for (const result of [smcSplit,smcMulti]) {
    assert.equal(result.smc.accessPC,PC+6n,'SMC must be armed at the CALL');
    assert.equal(result.smc.address,BigInt(STACK-8));
    assert.equal(result.smc.flag,1,'synthetic fault flag must reach the dispatcher');
    assert.equal(result.smc.signal,0);
    assert.equal(result.smc.trap,0);
    assert.equal(result.smc.completed,1);
    assert.equal(result.smc.completedAfter,2,'CALL completed exactly once');
    assert.equal(result.smc.siCode,0x53);
    assert.equal(result.smc.errCode,0x5802);
    assert.equal(result.status,0x57465801n,'snapshot translation miss');
    assert.equal(result.rip,PC+LEAF,'redispatch after the committed CALL');
    assert.equal(result.rsp,BigInt(STACK-8),'committed CALL stack pointer');
    assert.equal(result.pushed,PC+CONT,'committed return address');
    assert.equal(result.rax,PC+6n,'no leaf instruction may execute');
    assert.equal(result.top,SENTINEL);
    assert.deepEqual(result.accesses,[['store',BigInt(STACK-8),PC+CONT]]);
    assert.deepEqual(result.targets,[],'SMC must exit before resolving another block');
  }
  assert.equal(smcMulti.budget,smcSplit.budget,'same committed instruction boundary');

  // A failed stack write must not commit either RSP or the CALL target.
  function checkPf(result,pc,cont) {
    assert.equal(result.pf.accessPC,pc+6n,'fault is at CALL');
    assert.equal(result.pf.completed,1,'only the preceding LEA completed');
    assert.equal(result.pf.address,BigInt(STACK-8));
    assert.equal(result.pf.value,cont);
    assert.equal(result.pf.flag,1);
    assert.equal(result.pf.signal,0);
    assert.equal(result.pf.trap,14);
    assert.equal(result.pf.faultAddress,BigInt(STACK-8));
    assert.equal(result.pf.completedAfter,1,'faulting CALL did not complete');
    assert.equal(result.pf.siCode,0);
    assert.equal(result.pf.errCode,6);
    assert.equal(result.status,0x57465801n);
    assert.equal(result.rip,pc+6n,'retry the uncommitted CALL');
    assert.equal(result.rsp,BigInt(STACK),'RSP must remain uncommitted');
    assert.equal(result.rax,pc+6n);
    assert.equal(result.pushed,0n,'failed store did not write the stack');
    assert.equal(result.top,SENTINEL);
    assert.deepEqual(result.accesses,[]);
    assert.deepEqual(result.targets,[]);
  }
  const pfSplit=execute(caller,[leaf,cont],{pfPush:true});
  const pfMulti=execute(multi,[],{pfPush:true});
  report('H3_CANDIDATE_SPLIT_PF_PUSH',pfSplit);
  report('H3_CANDIDATE_MULTI_PF_PUSH',pfMulti);
  for (const result of [pfSplit,pfMulti]) checkPf(result,PC,PC+CONT);
  assert.equal(pfMulti.budget,pfSplit.budget,'same fault instruction boundary');

  // A negative rel32 CALL targets an address before this snapshot. Compile
  // once at PC, then execute those same Wasm bytes at MOVED with State.rip
  // as the frame base. LEA RAX and the pushed return address expose the base.
  assert.equal(frameCompiler.preRAColdControl(8,1n),1n,'frame-entry opt-in');
  const MOVED=0x500000n, negCode=Buffer.from(
    '488d0500000000' +    // lea rax,[rip+0] -> pc+7
    'e8b4ffffff' +        // call pc-64 (signed rel32 = -76)
    '4883c007c3','hex');  // continuation at pc+12
  const leafCode=Buffer.from('4883c003c3','hex');
  const negSingle=compile(PC,negCode,false,false,frameCompiler);
  const negMulti=compile(PC,negCode,true,false,frameCompiler);
  for (const [name,root] of [['single',negSingle],['multi',negMulti]]) {
    assert.equal(root.portable,1n,name+' must have a frame-relative certificate');
    for (const pc of [PC,MOVED]) {
      const leaf=pc-64n, cont=pc+12n, locations={pc,leaf,cont};
      const leafBlock=compile(leaf,leafCode,false,false);
      const contBlock=compile(cont,negCode.subarray(12),false,false);
      const normal=execute(root,[leafBlock,contBlock],locations);
      report('H3_CANDIDATE_NEG_'+name+'_NORMAL_'+pc.toString(16),normal,locations);
      assert.equal(normal.status,0n);
      assert.equal(normal.rip,SENTINEL);
      assert.equal(normal.rax,pc+17n,'frame-relative LEA and arithmetic');
      assert.equal(normal.rsp,BigInt(STACK+8));
      assert.equal(normal.pushed,cont,'frame-relative return address');
      assert.equal(normal.budget,58);
      assert.deepEqual(normal.targets,[leaf,cont,SENTINEL],'negative call target');
      const fault=execute(root,[leafBlock,contBlock],{...locations,pfPush:true});
      report('H3_CANDIDATE_NEG_'+name+'_PF_'+pc.toString(16),fault,locations);
      assert.equal(fault.pf.accessPC,pc+7n);
      assert.equal(fault.pf.completed,1);
      assert.equal(fault.pf.flag,1);
      assert.equal(fault.pf.signal,0);
      assert.equal(fault.pf.trap,14);
      assert.equal(fault.pf.siCode,0);
      assert.equal(fault.pf.faultAddress,BigInt(STACK-8));
      assert.equal(fault.pf.completedAfter,1);
      assert.equal(fault.pf.errCode,6);
      assert.equal(fault.pf.address,BigInt(STACK-8));
      assert.equal(fault.pf.value,cont);
      assert.equal(fault.status,0x57465801n);
      assert.equal(fault.rip,pc+7n);
      assert.equal(fault.rsp,BigInt(STACK));
      assert.equal(fault.rax,pc+7n);
      assert.equal(fault.pushed,0n);
      assert.deepEqual(fault.accesses,[]);
      assert.deepEqual(fault.targets,[]);
      const smc=execute(root,[leafBlock,contBlock],{...locations,smcPush:true});
      report('H3_CANDIDATE_NEG_'+name+'_SMC_'+pc.toString(16),smc,locations);
      assert.equal(smc.smc.accessPC,pc+7n);
      assert.equal(smc.smc.completed,1);
      assert.equal(smc.smc.flag,1);
      assert.equal(smc.smc.signal,0);
      assert.equal(smc.smc.trap,0);
      assert.equal(smc.smc.completedAfter,2);
      assert.equal(smc.smc.siCode,0x53);
      assert.equal(smc.smc.errCode,0x5802);
      assert.equal(smc.smc.address,BigInt(STACK-8));
      assert.equal(smc.status,0x57465801n);
      assert.equal(smc.rip,leaf,'signed frame-relative callee');
      assert.equal(smc.rsp,BigInt(STACK-8));
      assert.equal(smc.rax,pc+7n);
      assert.equal(smc.pushed,cont);
      assert.deepEqual(smc.accesses,[['store',BigInt(STACK-8),cont]]);
      assert.deepEqual(smc.targets,[]);
    }
  }
  console.log('H3_EXISTING_REGIONS_OK');
} finally {
  frameCompiler.close();
  compiler.close();
}
