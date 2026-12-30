// SPDX-License-Identifier: MIT
// CI adapter for the pinned Node H3 mode-3, memory32 experiment. The kernel
// owns the gate, draft authorization, execution revalidation and promotion.
import {readCirExecStats} from './cir-bridge.mjs';
import {createCirMemo} from './cir-memo.mjs';
import {createPortableCir} from './h3-portable.mjs';
import {createFixedPcMemo} from './h3-fixed-pc.mjs';
import {createJitMemo,matchesJitBlock,isBoundaryJitRequest,isPfnJitRequest,isPfnFrameBlock} from './h3-jit-memo.mjs';

const u32 = value => typeof value === 'bigint' ? Number(value) : Number(value) >>> 0;
const asPC = value => typeof value === 'bigint' ? value : BigInt(value);
const normalOptions = Object.freeze({
  multiblock:true, tailChaining:true, hoistFastMem:true, inlineTlb:false, mem32Table32:true,
});
const kernelNames = [
  'set_enabled', 'rebind_set_enabled', 'anti_churn_set_enabled',
  'can_attempt', 'stage_draft', 'exec_stats', 'chain_set_enabled', 'chain_stats',
];

// Diagnostic registry of Wasm blocks offered to the host. It never changes
// module bytes. Exact bytes are retained within a bounded window; only hashes
// and summaries are returned to the profiler.
function createHotRegistry() {
  const maxEntries=16384,maxBytes=64*1024*1024,maxBucket=32;
  const buckets=new Map(), lru=new Map();
  const counts={offered:0,windowOffered:0,evictions:0,oversize:0};
  let held=0,measuring=false,done=false;
  function remove(entry) {
    if (!lru.delete(entry)) return;
    held-=entry.bytes.length;
    const bucket=buckets.get(entry.key), i=bucket.indexOf(entry);
    if (i>=0) bucket.splice(i,1);
    if (!bucket.length) buckets.delete(entry.key);
    ++counts.evictions;
  }
  function hint(bytes) {
    let h=Math.imul(bytes.length,0x9e3779b1);
    for (let i=0;i<=8;++i)
      h=Math.imul(h^bytes[Math.floor((bytes.length-1)*i/8)],0x85ebca6b);
    return h>>>0;
  }
  function equal(a,b) {
    if (a.length!==b.length) return false;
    for (let i=0;i<a.length;++i) if (a[i]!==b[i]) return false;
    return true;
  }
  function trailer(bytes) {
    const p=bytes.length-19;
    if (p<8 || bytes[p]!==0 || bytes[p+1]!==17 || bytes[p+2]!==8 ||
        bytes[p+3]!==119 || bytes[p+4]!==97 || bytes[p+5]!==102 ||
        bytes[p+6]!==101 || bytes[p+7]!==120 || bytes[p+8]!==46) return null;
    const abi=bytes[p+9]===112 && bytes[p+10]===99 ? 'pc' :
      bytes[p+9]===102 && bytes[p+10]===112 ? 'fp' : null;
    if (!abi) return null;
    const pc=new DataView(bytes.buffer,bytes.byteOffset+p+11,8).getBigUint64(0,true);
    return {abi,pc:pc.toString(16)};
  }
  function note(pc,kind,bytes,source,decoded,limit,pages) {
    if (done || !(bytes instanceof Uint8Array) || !bytes.length) return;
    ++counts.offered;
    if (measuring) ++counts.windowOffered;
    if (bytes.length>maxBytes) { ++counts.oversize; return; }
    // entryPcModules compiles only the prefix. The private 19-byte
    // section binds a PC to an instance and never enters the V8 script.
    const tag=trailer(bytes);
    if (tag && tag.pc===pc.toString(16)) bytes=bytes.subarray(0,bytes.length-19);
    const key=hint(bytes);
    let bucket=buckets.get(key), entry=bucket?.find(e=>equal(e.bytes,bytes));
    if (!entry) {
      while (lru.size>=maxEntries || held+bytes.length>maxBytes)
        remove(lru.keys().next().value);
      bucket=buckets.get(key);
      if (bucket && bucket.length>=maxBucket) {
        remove(bucket[0]); bucket=buckets.get(key);
      }
      if (!bucket) { bucket=[]; buckets.set(key,bucket); }
      const copy=new Uint8Array(bytes);
      entry={key,bytes:copy,trailer:tag?.abi??null,offered:0,windowOffered:0,
        kinds:{jit:0,cold:0},pcs:[],pcOverflow:false};
      bucket.push(entry); held+=copy.length;
    } else lru.delete(entry);
    lru.set(entry,true);
    ++entry.offered;
    if (measuring) ++entry.windowOffered;
    ++entry.kinds[kind];
    if (!entry.input && source && kind==='jit' && bytes.length===1067) {
      entry.input={decoded,limit,pages,offset:Number(pc&4095n),available:source.length,prefix:Array.from(source.subarray(0,128))};
    }
    if (typeof pc==='bigint' && !entry.pcs.includes(pc)) {
      if (entry.pcs.length<8) entry.pcs.push(pc);
      else entry.pcOverflow=true;
    }
  }
  function begin() {
    if (measuring || done) throw Error('Invalid hot attribution phase');
    measuring=true;
    return true;
  }
  async function finish() {
    if (!measuring || done) throw Error('Invalid hot attribution finish');
    measuring=false; done=true;
    if (!globalThis.crypto?.subtle) throw Error('SHA-256 unavailable in worker');
    const entries=[...lru.keys()], modules=[], retainedBytes=held;
    buckets.clear(); lru.clear(); held=0;
    for (let i=0;i<entries.length;i+=64) {
      const group=entries.slice(i,i+64);
      const hashes=await Promise.all(group.map(e=>crypto.subtle.digest('SHA-256',e.bytes)));
      for (let j=0;j<group.length;++j) {
        const e=group[j];
        const sha256=Array.from(new Uint8Array(hashes[j]),v=>v.toString(16).padStart(2,'0')).join('');
        modules.push({sha256,input:e.input,bytes:e.bytes.length,trailer:e.trailer,offered:e.offered,
          windowOffered:e.windowOffered,kinds:e.kinds,pcs:e.pcs.map(pc=>pc.toString(16)),
          pcOverflow:e.pcOverflow});
      }
    }
    return {counts:{...counts},retainedBytes,maxBytes,maxEntries,modules};
  }
  function clear() { done=true; measuring=false; buckets.clear(); lru.clear(); held=0; }
  function snapshot() { return {...counts,entries:lru.size,bytes:held,done}; }
  return {note,begin,finish,clear,snapshot};
}

export function createH3Execution(mode, compiler, createImports, memory, kernelExports, requested) {
  const hot=globalThis.h3HotAttribution ? createHotRegistry() : null;
  if (hot) {
    globalThis.beginH3HotAttribution=()=>hot.begin();
    globalThis.finishH3HotAttribution=()=>hot.finish();
  }
  const enabled=requested!==null;
  if (enabled ? mode!=='hybrid' : mode!=='jit') throw Error('Invalid H3 execution mode');
  if (enabled && (!requested || ![2,3].includes(requested.coldSB) ||
      ![0,1].includes(requested.ac) || ![16,32,64,128,256,512,1024].includes(requested.threshold) ||
      ![0,1,2,3].includes(requested.chainMode ?? 0)))
    throw Error('Invalid H3 cold policy');
  const config=enabled ? Object.freeze({
    coldSB:requested.coldSB, ac:requested.ac, threshold:requested.threshold,
    chainMode:requested.chainMode ?? 0,
  }) : null;
  if (typeof compiler.preRAColdControl!=='function' ||
      typeof compiler.getPreRAColdStats!=='function') throw Error('Missing H3 compiler controls');

  const base=createImports(compiler, memory);
  if (globalThis.h3CirMemo!==undefined && typeof globalThis.h3CirMemo!=='boolean')
    throw Error('Invalid H3 CIR memo flag');
  if (!enabled && globalThis.h3CirMemo===true) throw Error('CIR memo requires H3');
  // One memo per VM and immutable compile policy. The SDK key additionally
  // checks the exact PC, all input bytes, cold instruction limit and pages.
  const memo=enabled && globalThis.h3CirMemo===true
    ? createCirMemo({expanded:true,segmented:true}) : null;
  const portable=globalThis.h3Portable ?
    createPortableCir({dynamicExit:!!globalThis.h3Dynamic,contentSets:globalThis.h3ContentSets,maxBytes:globalThis.h3MaxMiB*1024*1024,maxEntries:globalThis.pageWindows ? 65536 : globalThis.h3MaxMiB*1024,pageWindows:globalThis.pageWindows,allowRel32:globalThis.h3Rel32}) : null;
  const warmMode=globalThis.h3WarmRecord??null;
  if (warmMode!==null && (!['verify','replay'].includes(warmMode) || !portable))
    throw Error('Invalid H3 warm record mode');
  const warm=warmMode ? {lookups:0,hits:0,verified:0,mismatched:0,different:0,
    bodyDifferent:0,replayed:0,stageRejected:0,released:false} : null;
  const fixed=globalThis.h3Fixed ? createFixedPcMemo() : null;
  const proof={verified:0, mismatched:0, different:0, bodyDifferent:0, bodyEligible:0, maskEligible:0, released:false,
    replayed:0, replayRejected:0};
  let phase='idle';
  const reasons = Object.create(null);
  const refusal = new Uint32Array(32);
  const coldGlobalMode=globalThis.h3ColdGlobal??null;
  if (coldGlobalMode!==null && (!['verify','replay'].includes(coldGlobalMode) ||
      !enabled || config.coldSB!==3 || globalThis.h3Diagnostic ||
      typeof compiler.getUsedBranchPage!=='function'))
    throw Error('Invalid H3 cold global mode');
  const frameBinding=globalThis.h3FrameBinding??false;
  if (typeof frameBinding!=='boolean' || (frameBinding && (!enabled || config.coldSB!==3 ||
      globalThis.h3Diagnostic || (!globalThis.h3PcMode && !coldGlobalMode) ||
      (globalThis.h3PcMode && (!['verify','replay'].includes(globalThis.h3PcMode) || !globalThis.h3Portable)))))
    throw Error('Invalid H3 frame binding configuration');
  const boundary=globalThis.h3Boundary??false;
  if (typeof boundary!=='boolean' || (boundary && (!frameBinding ||
      !['verify','replay'].includes(globalThis.h3PcMode))))
    throw Error('Boundary reuse requires normal frame JIT memo');
  const boundaryProof=boundary ? {lookups:0,hits:0,eligible:0,verified:0,replayed:0,
    rejected:0,stored:0,released:false} : null;
  const framePfn=globalThis.h3FramePfn??false;
  if (typeof framePfn!=='boolean' || (framePfn && (!frameBinding ||
      !['verify','replay'].includes(globalThis.h3PcMode) || typeof compiler.getUsedBranchPage!=='function')))
    throw Error('Frame PFN proof requires normal frame JIT memo');
  const pfnProof=framePfn ? {fresh:0,replayed:0,moved:0,memoCertified:0,
    delivered:0,mismatch:0,rejected:0,discarded:0,released:false} : null;
  function bindFrame() {
    if (frameBinding && compiler.preRAColdControl(8,1n)!==1n)
      throw Error('Missing frame entry control');
    if (boundary && compiler.preRAColdControl(11,1n)!==1n)
      throw Error('Missing boundary frame entry control');
  }
  // This instance contains only SB3 cold-decline blocks. The normal JIT memo
  // below is deliberately separate, even when both use the same compiler.
  const split=!!globalThis.h3Joint;
  if (split && (!coldGlobalMode || !globalThis.h3PcMode)) throw Error('Split requires both translation policies');
  const coldGlobalMemo=coldGlobalMode ? createJitMemo({frame:frameBinding,small:split,rebalance:split}) : null;
  const coldGlobalProof=coldGlobalMemo ? {eligible:0,exact:0,moved:0,replayed:0,
    capacityFallbacks:0,released:false} : null;
  let coldGlobalPhase='idle';
  function bindCold() {
    // Binding must be enabled before the first recorded cold trial.
    if (compiler.preRAColdControl(4,1n)!==1n) throw Error('No cold global PC binding');
    if (compiler.preRAColdControl(6,1n)!==1n || (coldGlobalMode==='verify' && compiler.preRAColdControl(7,1n)!==1n))
      throw Error('Missing cold entry control');
    if (globalThis.h3Prefix && compiler.preRAColdControl(9,1n)!==1n)
      throw Error('Missing early prefix support');
    bindFrame();
  }
  if (coldGlobalMemo && !globalThis.h3Online) globalThis.setColdGlobalPhase=next=>{
    if (coldGlobalPhase==='idle' && next==='record') {
      bindCold();
      coldGlobalPhase=next;
    } else if (coldGlobalPhase==='record' && next==='verify') coldGlobalPhase=next;
    else throw Error('Unexpected cold global phase '+coldGlobalPhase+' -> '+next);
  };
  const jitMemo=globalThis.h3PcMode ? createJitMemo({frame:frameBinding,boundary,room:split,pfn:framePfn,rebalance:split}) : null;
  const rollingFlag=globalThis.h3Rolling??false;
  if (typeof rollingFlag!=='boolean' || (rollingFlag && (!enabled || globalThis.h3Diagnostic ||
      (!portable && !coldGlobalMemo && !jitMemo) || (jitMemo && !portable))))
    throw Error('Invalid H3 rolling mode');
  const rolling=rollingFlag ? {cirWrites:0,jitWrites:0,coldWrites:0,released:false} : null;
  const jitProof={inherited:0,inheritedMoved:0,eligible:0,exact:0,moved:0,replayed:0,released:false};
  const online=globalThis.h3Online===true;
  if (online && (!rolling || !portable || !coldGlobalMemo || !jitMemo || warm))
    throw Error('Online reuse requires a complete rolling policy');
  let replayLength=null, pfnConsumed=null;
  function resetRequest() {
    replayLength=null; requestedPage=0n;
    if (pfnConsumed!==null) { ++pfnProof.discarded; pfnConsumed=null; }
  }
  if (portable) {
    if (!enabled || memo || globalThis.h3Diagnostic || config.coldSB!==3)
      throw Error('Unexpected relocation policy');
    if (!globalThis.h3Online) globalThis.setPortablePhase=next=>{
      if ((phase==='idle' && next==='record') || (phase==='record' && next==='verify')) phase=next;
      else throw Error('Unexpected phase transition '+phase+' -> '+next);
      // The default verify phase is read only. Rolling mode keeps the same
      // bounded LRU live; only fresh, fully accepted results may be added.
      if (next==="verify" && !rolling) portable.freeze();
      if (jitMemo && next==='record') {
        if (compiler.preRAColdControl(4,1n)!==1n) throw Error('No PC binding control');
        bindFrame();
      }
    };
  }
  function currentProof() {
    return globalThis.h3BodyProof ? compiler.coldProof() : {mask:compiler.coldMask(), fixups:[]};
  }
  function sameFixups(a,b) {
    return a.length===b.length && a.every((f,i)=>f.offset===b[i].offset && f.width===b[i].width);
  }
  function compareFresh(candidate,pc,cold,target=proof) {
    const expected=candidate.cir, actual=cold.coldIR;
    const {mask,fixups}=currentProof(), consumed=Number(compiler.getLastDecodedBytes());
    const diff=actual ? expected.findIndex((v,i)=>actual[i]!==v) : -1;
    if (actual?.length!==expected.length || diff!==-1 ||
        mask!==candidate.mask || !sameFixups(fixups,candidate.fixups) || consumed!==candidate.consumed) {
      if (!target.mismatched++) console.error('H3_MISMATCH '+JSON.stringify({
        warm:target===warm,pc:pc.toString(16),source:candidate.sourcePC.toString(16),diff,mask,consumed,
        priorMask:candidate.mask,priorBytes:candidate.consumed,fixups,priorFixups:candidate.fixups,
        expected:expected.length,actual:actual?.length,old:expected[diff],now:actual?.[diff],
      }));
      return false;
    }
    ++target.verified;
    if (candidate.sourcePC!==pc) {
      ++target.different;
      if (candidate.fixups.length) ++target.bodyDifferent;
    }
    return true;
  }
  if (memo && globalThis.h3Diagnostic)
    throw Error('CIR memo requires the normal H3 authorization policy');
  const memoEvents=memo ? {
    staged:0, stageRejected:0, invalidCandidates:0, nativeFallbacks:0, unsupportedFormats:0,
    releasedEntries:0, releasedBytes:0, released:false,
  } : null;
  function validMemo(hit, pc, bytes, limit, capacity) {
    if (!(hit?.cir instanceof Uint8Array) || hit.cir.byteLength<40 ||
        hit.cir.byteLength>u32(capacity) || hit.cir.byteLength>16384 ||
        !Number.isSafeInteger(hit.consumedBytes) || hit.consumedBytes<=0 ||
        hit.consumedBytes>bytes.byteLength || hit.consumedBytes>256 ||
        !Number.isSafeInteger(hit.decoded) || hit.decoded<=0 || hit.decoded>limit) return false;
    const header=new DataView(hit.cir.buffer,hit.cir.byteOffset,hit.cir.byteLength);
    return header.getUint32(0)===0x43495233 &&
      header.getUint32(4,true)===hit.cir.byteLength && header.getBigUint64(8,true)===pc;
  }
  function rememberMemo(pc, bytes, limit, pages, cold, guestLen) {
    if (!memo) return;
    const cir=cold.coldIR;
    if (!(cir instanceof Uint8Array) || cir.byteLength<4 ||
        new DataView(cir.buffer,cir.byteOffset,4).getUint32(0)!==0x43495233) {
      ++memoEvents.unsupportedFormats;
      return;
    }
    // The SDK copies and validates the complete CIR3 header and source key.
    memo.remember(pc,bytes,limit,pages,{cir,consumedBytes:guestLen,decoded:cold.telemetry.decoded});
  }
  const diagnostic = globalThis.h3Diagnostic;
  const recent = new Map(), chronological=[];
  if (diagnostic) globalThis.reportIR = ip => {
    const rip = BigInt('0x'+ip);
    const first = chronological.findIndex(row=>BigInt('0x'+row.pc) === rip-11n);
    for(const row of chronological.slice(Math.max(0,first-18),first+2))
      console.error('H3_CALL '+JSON.stringify(row));
  };
  let configured=false, checked=false, controlsReady=false, requestedPage=0n, final=null;
  const m={
    requests:0, coldCalls:0, jitCalls:0, attempts:0, staged:0, declined:0,
    fallbacks:0, gateRejected:0, stageRejected:0, tooLarge:0,
    needPage:0, needBranchPage:0, stagedBytes:0, directBlocks:0,
    withBranch:0, secondPage:0, unavailable:0, plain:0, bound:0, fixedReplay:0, fixedProof:0,
  };
  function kernel() {
    const e=kernelExports();
    if (!checked) {
      for (const n of kernelNames)
        if (typeof e?.['kwfex_abi10_cir_'+n]!=='function') throw Error('Missing H3 kernel export: '+n);
      checked=true;
    }
    return e;
  }
  function copyResult(mem, output, capacity, countPtr, result, entryPC, kind, input, limit) {
    if (result.needBranchPage!==undefined) {
      requestedPage=asPC(result.needBranchPage);
      ++m.needBranchPage;
      return 5;
    }
    if (result.needPage!==undefined) { ++m.needPage; return -1; }
    if (!result.block || result.block.byteLength>u32(capacity)) return 0;
    if (hot) hot.note(entryPC,kind,result.block,input,result.telemetry.decoded,limit,mem.buffer.byteLength/65536);
    new Uint8Array(mem.buffer,u32(output),result.block.byteLength).set(result.block);
    new DataView(mem.buffer).setUint32(u32(countPtr),result.telemetry.decoded,true);
    return result.block.byteLength;
  }
  function stagePortable(e,candidate,pc,mem,output,capacity) {
    if (candidate.cir.length>u32(capacity) || candidate.consumed<1 || candidate.consumed>256)
      return false;
    new Uint8Array(mem.buffer,u32(output),candidate.cir.length).set(candidate.cir);
    return Number(e.kwfex_abi10_cir_stage_draft(
      pc,candidate.consumed,output,candidate.cir.length))===1;
  }
  function jit(mem, pc, bytes, limit, countPtr, output, capacity, branchPage, prior, normalPfn=true) {
    ++m.jitCalls;
    const options=branchPage===undefined ? normalOptions : {...normalOptions,branchPage};
    const pages=mem.buffer.byteLength/65536;
    // Only the single-page, fixed JIT policy is eligible. Explicitly staged
    // branch-page requests always go through the full two-page interface.
    const cacheable=jitMemo && branchPage===undefined && phase!=='idle';
    const crossing=boundary && cacheable && isBoundaryJitRequest(pc,bytes,limit);
    const pfnRequest=framePfn && normalPfn && branchPage===undefined &&
      isPfnJitRequest(pc,bytes,limit,pages);
    const hit=prior ?? (cacheable && (phase==='verify' || globalThis.h3FirstUse) && jitMemo.lookup(pc,bytes,limit,pages));
    if (crossing && (phase==='verify' || globalThis.h3FirstUse)) {
      ++boundaryProof.lookups;
      if (hit) ++boundaryProof.hits;
    }
    if (hit && globalThis.h3PcMode==='replay' && (!pfnRequest || hit.pfnCertified) &&
        hit.result.block.length<=u32(capacity)) {
      const size=copyResult(mem,output,capacity,countPtr,hit.result,pc,'jit',bytes,limit);
      if (size>0) {
        replayLength=hit.consumed;
        ++jitProof.replayed;
        if (crossing) ++boundaryProof.replayed;
        if (hit.moved) ++jitProof.moved;
        if (pfnRequest && hit.pfnCertified) {
          pfnConsumed=hit.consumed;
          ++pfnProof.replayed;
          if (hit.moved) ++pfnProof.moved;
        }
      }
      return size;
    }
    // Exact reuse applies only to requests that are already going to pure
    // JIT. A fixed-PC hit is not evidence of heat and never skips a CIR trial.
    const priorFixed=fixed && cacheable && !crossing && !hit && fixed.lookup('jit',pc,bytes,limit,pages);
    if (priorFixed && globalThis.h3PcMode==='replay' &&
        priorFixed.result.block.length<=u32(capacity)) {
      ++m.fixedReplay;
      replayLength=priorFixed.consumed;
      return copyResult(mem,output,capacity,countPtr,priorFixed.result,pc,'jit',bytes,limit);
    }
    const result=compiler.compile(pc,bytes,limit,pages,options);
    let pfnFresh=null;
    if (branchPage!==undefined) ++m[branchPage ? 'withBranch' : 'secondPage'];
    if (cacheable) {
      let eligible=!!result.block && result.block.length<=u32(capacity) &&
        compiler.preRAColdControl(5)===1n && compiler.getUsedBranchPage()===0n;
      const consumed=compiler.getLastDecodedBytes();
      const pfnEligible=pfnRequest && eligible &&
        result.coldDeclined===undefined && wholeBlock(result,consumed,bytes) &&
        Number.isSafeInteger(result.telemetry?.decoded) && result.telemetry.decoded>0 &&
        result.telemetry.decoded<=limit && isPfnFrameBlock(result.block,pc);
      if (pfnEligible) pfnFresh=consumed;
      if (crossing) {
        eligible=eligible && result.coldDeclined!==true && result.telemetry?.decoded===1 &&
          wholeBlock(result,consumed,bytes) && consumed>4096-Number(pc&4095n);
        if (eligible) ++boundaryProof.eligible; else ++boundaryProof.rejected;
      }
      if (eligible) ++jitProof.eligible;
      if (!hit && !eligible && result.block) {
        const n=Number(compiler.preRAColdControl(10));
        ++refusal[n>=0 && n<31 ? n : 31];
      }
      if (!hit) ++m[eligible ? 'bound' : result.block ? 'plain' : 'unavailable'];
      if (hit) {
        if (!eligible || consumed!==hit.consumed ||
            result.telemetry.decoded!==hit.result.telemetry.decoded ||
            !matchesJitBlock(result.block,hit.result.block,pc,hit.sourcePC,frameBinding))
          throw Error('Relocated JIT disagrees with fresh compilation at '+pc.toString(16));
        ++jitProof.exact;
        if (crossing) ++boundaryProof.verified;
        if (hit.moved) ++jitProof.moved;
      }
      const rollingWrite=rolling && phase==='verify' && !hit && result.coldDeclined!==true &&
        (rollingRequest(pc,bytes,limit,pages) || crossing) && wholeBlock(result,consumed,bytes);
      if (fixed && !crossing && !hit && !eligible && rollingWrite && result.block.length<=u32(capacity) &&
          compiler.getUsedBranchPage()===0n) {
        if (!priorFixed) fixed.remember('jit',pc,bytes,limit,pages,{
          block:result.block,telemetry:{decoded:result.telemetry.decoded}},consumed);
      }
      if (priorFixed) {
        const old=priorFixed.result;
        if (eligible || !rollingWrite || compiler.getUsedBranchPage()!==0n ||
            priorFixed.consumed!==consumed || result.telemetry.decoded!==old.telemetry.decoded ||
            result.block.length!==old.block.length || old.block.some((b,i)=>b!==result.block[i]))
          throw Error('Fixed PC result disagrees with fresh JIT');
        ++m.fixedProof;
      }
      if (eligible && (phase==='record' || rollingWrite)) {
        const stored=jitMemo.remember(pc,bytes,limit,pages,{
          block:result.block,telemetry:{decoded:result.telemetry.decoded}},consumed);
        if (rollingWrite && stored) ++rolling.jitWrites;
        if (crossing && stored) ++boundaryProof.stored;
      }
    }
    const size=copyResult(mem,output,capacity,countPtr,result,pc,'jit',bytes,limit);
    if (size>0 && pfnFresh!==null) {
      const certified=jitMemo.certify(pc,bytes,limit,pages,result,pfnFresh);
      if (certified===false) ++pfnProof.rejected;
      else {
        if (certified) ++pfnProof.memoCertified;
        pfnConsumed=pfnFresh;
        ++pfnProof.fresh;
      }
    }
    return size;
  }
  function rollingRequest(pc,bytes,limit,pages) {
    return typeof pc==='bigint' && pc>0n && pc<(1n<<47n) &&
      bytes instanceof Uint8Array && bytes.length>0 && bytes.length<=4096-Number(pc&4095n) &&
      Number.isSafeInteger(limit) && limit>0 && limit<=256 &&
      Number.isSafeInteger(pages) && pages>0 && pages<=262144;
  }
  function wholeBlock(result,consumed,bytes) {
    return result?.needPage===undefined && result?.needBranchPage===undefined &&
      result?.coldIR===undefined && result?.block instanceof Uint8Array && result.block.length>0 &&
      Number.isSafeInteger(consumed) && consumed>0 && consumed<=bytes.length;
  }
  function compileSnapshot(pcArg, ptr, length, countPtr, output, capacity, maxInstructions) {
    resetRequest();
    let normalPfn=true;
    const mem=memory();
    if (!mem) return 0;
    const pc=asPC(pcArg), bytes=new Uint8Array(mem.buffer,u32(ptr),u32(length)).slice();
    const limit=Math.min(64,Number(maxInstructions)), pages=mem.buffer.byteLength/65536;
    if (!Number.isSafeInteger(limit) || limit<1) throw Error('Invalid H3 instruction limit');
    ++m.requests;
    const event=diagnostic && {pc:pc.toString(16),n:m.requests,bytes:Array.from(bytes.subarray(0,80),n=>n.toString(16).padStart(2,'0')).join('')};
    if (event && recent.size<8192) {
      recent.set(pc,event);
      chronological.push(event);
      if (typeof kernelExports().kwfex_abi10_cir_read_handoff_trace==='function' && (pc & 4095n)===576n) {
        const base = Number(kernelExports().kwfex_abi10_cir_read_handoff_trace(0n));
        const events = new BigUint64Array(mem.buffer, base, 64*8);
        const path = [];
        for(let i=48; i<64; ++i) path.push([Number(events[i*8]&255n),events[i*8+2].toString(16),events[i*8+3].toString(16)]);
        event.path=path;
      }
    }
    const e=kernel();
    if (enabled) {
      if (!configured) {
        if (Number(e.kwfex_abi10_cir_set_enabled(1,config.threshold))!==1)
          throw Error('H3 cold IR configuration failed');
        if (diagnostic !== 'diag-post' && compiler.preRAColdControl(1,1n)!==1n) throw Error('H3 Pre-RA enable failed');
        // All three caches are live from the first request. No process or
        // workload boundary is needed to admit or validate a translation.
        if (online) {
          bindCold();
          phase=coldGlobalPhase='verify';
        }
        configured=true;
      }
      // A full cross-page instruction is supplied only after the dispatcher's
      // real NeedPage fetch and second-page authorization. CIR and cold-global
      // never consume this request; it is an ordinary single-instruction JIT.
      if (boundary && phase!=='idle' && isBoundaryJitRequest(pc,bytes,limit))
        return jit(mem,pc,bytes,limit,countPtr,output,capacity);
      if (Number(e.kwfex_abi10_cir_can_attempt(pc))!==0) {
        // A previously promoted translation is a better heat hint than
        // starting a new counter at zero. Only the ordinary single-page JIT
        // memo participates. The separate cold fallback namespace is not a
        // promotion. Inputs include the exact bytes, limit and page geometry.
        // The kernel still installs and authorizes the returned block afresh.
        if (globalThis.h3InheritHot && jitMemo &&
            (phase==='verify' || (phase==='record' && globalThis.h3FirstUse))) {
          const prior=jitMemo.lookup(pc,bytes,limit,pages);
          if (prior) {
            ++jitProof.inherited;
            if (prior.moved) ++jitProof.inheritedMoved;
            return jit(mem,pc,bytes,limit,countPtr,output,capacity,undefined,prior);
          }
        }
        ++m.attempts;
        const coldLimit=Math.min(32,limit);
        let fromMemo=false;
        if (memo) {
          const hit=memo.lookup(pc,bytes,coldLimit,pages);
          if (hit) {
            if (validMemo(hit,pc,bytes,coldLimit,capacity)) {
              new Uint8Array(mem.buffer,u32(output),hit.cir.byteLength).set(hit.cir);
              // The same kernel stage and subsequent execution authorization
              // are required on every hit. No cached permission is retained.
              if (Number(e.kwfex_abi10_cir_stage_draft(
                  pc,hit.consumedBytes,output,hit.cir.byteLength))===1) {
                ++m.staged;
                m.stagedBytes+=hit.cir.byteLength;
                ++memoEvents.staged;
                return -5;
              }
              ++m.stageRejected;
              ++memoEvents.stageRejected;
            } else ++memoEvents.invalidCandidates;
            // A failed authorization concerns this draft only. Retry the
            // normal compiler without dropping unrelated translations.
            fromMemo=true;
            ++memoEvents.nativeFallbacks;
          }
        }
        // Only candidates produced by the previous child. Both arms still
        // require a live authorization and the same per-dispatch draft checks.
        const candidate=phase==='verify' && portable.lookup(pc,bytes,coldLimit,pages);
        if (candidate && globalThis.h3Replay) {
          if (stagePortable(e,candidate,pc,mem,output,capacity)) {
            ++m.staged;
            m.stagedBytes+=candidate.cir.length;
            ++proof.replayed;
            if (candidate.sourcePC!==pc) {
              ++proof.different;
              if (candidate.fixups.length) ++proof.bodyDifferent;
            }
            return -5;
          }
          ++proof.replayRejected;
        }
        // Only the path that would call the SB3 cold trial can consult
        // this memo. Live can_attempt and both CIR paths have already run.
        // A rejected CIR draft still takes the original fresh compile path.
        const coldGlobalHit=coldGlobalMemo &&
          (coldGlobalPhase==='verify' || (coldGlobalPhase==='record' && globalThis.h3FirstUse)) &&
          !candidate && !fromMemo
          ? coldGlobalMemo.lookup(pc,bytes,limit,pages) : null;
        if (coldGlobalHit && coldGlobalHit.result.coldDeclined!==true)
          throw Error('Non-decline block in cold global memo');
        if (coldGlobalHit && coldGlobalMode==='replay') {
          if (coldGlobalHit.result.block.length<=u32(capacity)) {
            const size=copyResult(mem,output,capacity,countPtr,coldGlobalHit.result,pc,'cold');
            if (size>0) {
              replayLength=coldGlobalHit.consumed;
              ++coldGlobalProof.replayed;
              if (coldGlobalHit.moved) ++coldGlobalProof.moved;
              ++m.declined; ++m.directBlocks;
              return size;
            }
          } else ++coldGlobalProof.capacityFallbacks;
        }
        let warmCandidate=null;
        if (warm && phase==='record') {
          ++warm.lookups;
          warmCandidate=portable.lookupRecord(pc,bytes,coldLimit,pages);
          if (warmCandidate) {
            ++warm.hits;
            if (warmMode==='replay') {
              if (stagePortable(e,warmCandidate,pc,mem,output,capacity)) {
                ++m.staged; m.stagedBytes+=warmCandidate.cir.length; ++warm.replayed;
                if (warmCandidate.sourcePC!==pc) {
                  ++warm.different;
                  if (warmCandidate.fixups.length) ++warm.bodyDifferent;
                }
                return -5;
              }
              // A rejected draft must use a fresh compile, just as in verify.
              ++warm.stageRejected;
            }
          }
        }
        ++m.coldCalls;
        // SB3 retains the normal tail/hoist options in its single-block
        // trial. SB2 emits a provisional unchained block and retries on decline.
        const cold=compiler.compile(pc,bytes,Math.min(32,limit),pages,{
          coldTrial:true, coldProbe:false, coldReadOnly:false,
          multiblock:false, tailChaining:config.coldSB===3, hoistFastMem:config.coldSB===3,
          inlineTlb:false, mem32Table32:true,
        });
        if (coldGlobalMemo) {
          if (coldGlobalMode==='verify' && coldGlobalPhase!=='idle') {
            const cause=cold.coldIR ? compiler.postRaReason() :
              (cold.block ? 'jit:'+cold.rejectReason+':'+cold.rejectOpName : '');
            if(cause) reasons[cause]=(reasons[cause]??0)+1;
          }
          // Control 5 certifies the compiler's pure PC-template contract.
          // A valid final wafex.pc field alone is not a relocation proof.
          const eligible=cold.coldDeclined===true && cold.coldIR===undefined &&
            cold.needPage===undefined && cold.needBranchPage===undefined &&
            cold.block instanceof Uint8Array && cold.block.length>0 &&
            cold.block.length<=u32(capacity) && Number.isSafeInteger(cold.telemetry?.decoded) &&
            cold.telemetry.decoded>0 && cold.telemetry.decoded<=coldLimit && typeof cold.rejectReason==='string' &&
            typeof cold.rejectOpName==='string' && compiler.getUsedBranchPage()===0n &&
            compiler.preRAColdControl(5)===1n;
          const consumed=Number(compiler.getLastDecodedBytes());
          if (eligible) ++coldGlobalProof.eligible;
          if (coldGlobalHit) {
            const expected=coldGlobalHit.result;
            if (!eligible || consumed!==coldGlobalHit.consumed ||
                cold.telemetry?.decoded!==expected.telemetry.decoded ||
                cold.rejectReason!==expected.rejectReason || cold.rejectOpName!==expected.rejectOpName ||
                !matchesJitBlock(cold.block,expected.block,pc,coldGlobalHit.sourcePC,frameBinding))
              throw Error('Cold global disagrees with fresh SB3 trial at '+pc.toString(16));
            ++coldGlobalProof.exact;
            if (coldGlobalHit.moved) ++coldGlobalProof.moved;
          }
          const rollingWrite=rolling && coldGlobalPhase==='verify' && !coldGlobalHit &&
            rollingRequest(pc,bytes,limit,pages) && wholeBlock(cold,consumed,bytes);
          if (eligible && (coldGlobalPhase==='record'||rollingWrite) && !candidate && !fromMemo) {
            // limit is the original request; the SB3 limit is min(32, limit).
            // The private memo checks the entire snapshot, offset and pages,
            // and validates/patches only the compiler-bound PC field.
            const stored=coldGlobalMemo.remember(pc,bytes,limit,pages,{
              block:cold.block,telemetry:{decoded:cold.telemetry.decoded},coldDeclined:true,
              rejectReason:cold.rejectReason,rejectOpName:cold.rejectOpName,
            },consumed);
            if (rollingWrite && stored) ++rolling.coldWrites;
          }
        }
        if (warmCandidate && !compareFresh(warmCandidate,pc,cold,warm))
          throw Error('Warm record disagrees with fresh CIR at '+pc.toString(16));
        if (candidate && !globalThis.h3Replay) compareFresh(candidate,pc,cold);
        if (cold.needBranchPage!==undefined) {
          requestedPage=asPC(cold.needBranchPage);
          ++m.needBranchPage;
          return 5;
        }
        if (cold.needPage!==undefined) { ++m.needPage; return -1; }
        if (cold.coldIR) {
          const guestLen=Number(compiler.getLastDecodedBytes());
          if (cold.coldIR.byteLength<=u32(capacity) && guestLen>0 &&
              guestLen<=bytes.byteLength && guestLen<=256) {
            new Uint8Array(mem.buffer,u32(output),cold.coldIR.byteLength).set(cold.coldIR);
            if (Number(e.kwfex_abi10_cir_stage_draft(
                pc,guestLen,output,cold.coldIR.byteLength))===1) {
              if(event) {
                event.guestLen=guestLen;
                event.cir=Array.from(cold.coldIR.subarray(0,1024),n=>n.toString(16).padStart(2,'0')).join('');
              }
              ++m.staged;
              m.stagedBytes+=cold.coldIR.byteLength;
              if(!fromMemo) rememberMemo(pc,bytes,coldLimit,pages,cold,guestLen);
              // A rejected draft, a reused draft, or an existing candidate
              // cannot populate the rolling cache. This is a fresh CIR whose
              // complete draft was accepted by the current kernel.
              const rollingWrite=rolling && phase==='verify' && !candidate && !fromMemo &&
                rollingRequest(pc,bytes,coldLimit,pages);
              if (phase==='record' || rollingWrite) {
                const {mask,fixups}=currentProof();
                if (phase==='record') {
                  if (mask) ++proof.maskEligible;
                  if (mask && fixups.length) ++proof.bodyEligible;
                }
                const stored=portable.remember(pc,bytes,coldLimit,pages,cold.coldIR,guestLen,mask,fixups);
                if (rollingWrite && stored) ++rolling.cirWrites;
              }
              return -5;
            }
            ++m.stageRejected;
          } else ++m.tooLarge;
        }
        if (cold.coldDeclined) { ++m.declined; normalPfn=false; }
        if (cold.block && config.coldSB===3) {
          // Node SB3 adopts this already adapted, normally chained block.
          // Count it only after it actually fits and is copied to the kernel.
          const size=copyResult(mem,output,capacity,countPtr,cold,pc,'cold');
          if (size>0) ++m.directBlocks;
          return size;
        }
        ++m.fallbacks;
      } else ++m.gateRejected;
    }
    // A rejected draft never publishes its provisional output. Recompile
    // using the original, owned input and full normal options.
    return jit(mem,pc,bytes,limit,countPtr,output,capacity,undefined,undefined,normalPfn);
  }
  function compileSnapshot2Page(pcArg,p1Ptr,p1Len,p2BaseArg,p2Ptr,p2Len,
      countPtr,output,capacity,maxInstructions,flags) {
    resetRequest();
    const mem=memory();
    if (!mem) return 0;
    const pc=asPC(pcArg), p2Base=asPC(p2BaseArg), size=u32(p2Len);
    const bytes=new Uint8Array(mem.buffer,u32(p1Ptr),u32(p1Len)).slice();
    const limit=Math.min(64,Number(maxInstructions));
    if (!Number.isSafeInteger(limit) || limit<1) throw Error('Invalid H3 instruction limit');
    const want=(u32(flags)&0x01000000)!==0;
    let staged=false;
    try {
      if (want && p2Base!==0n && size>0) {
        if (size>4096 || (p2Base&4095n)!==0n) return 0;
        compiler.stageBranchPage(p2Base,new Uint8Array(mem.buffer,u32(p2Ptr),size).slice());
        staged=true;
      } else compiler.clearBranchPage();
      // This is the native Node two-page bridge, including its staging cleanup.
      return jit(mem,pc,bytes,limit,countPtr,output,capacity,want && staged);
    } finally {
      if (staged) compiler.clearBranchPage();
    }
  }
  function snapshot() {
    if (final) return final;
    const stats=readCirExecStats(kernelExports(),memory());
    const preRA=compiler.getPreRAColdStats();
    const memoStats=memo ? memo.snapshot() : null;
    const coldMemo=memoStats ? {...memoStats,...memoEvents,
      invalidations:memoStats.replacements} : null;
    return {mode, config, calls:m.coldCalls+m.jitCalls-jitProof.replayed-m.fixedReplay, preRA, stats, linked:null, coldMemo,
      rolling:rolling ? {...rolling,phase,coldGlobalPhase} : null,
      jitProof:jitMemo ? {...jitMemo.snapshot(),...jitProof} : null,
      ...(boundaryProof ? {boundary:{...boundaryProof}} : {}),
      ...(pfnProof ? {framePfn:{...pfnProof}} : {}),
      fixed:fixed?.snapshot(),reasons:{...reasons},coldGlobal:coldGlobalMemo ? {...coldGlobalMemo.snapshot(),...coldGlobalProof} : null,
      portable:portable ? {...portable.snapshot(),...proof} : null,
      early:globalThis.h3Prefix ? compiler.earlyPrefixCount() : 0,
      warmRecord:warm ? {...warm} : null,
      cold:enabled ? {compileCalls:m.coldCalls, attempts:m.attempts, hits:m.staged,
        fallbacks:m.fallbacks, declined:m.declined, gateRejected:m.gateRejected,
        stageRejected:m.stageRejected, tooLarge:m.tooLarge, directBlocks:m.directBlocks, needPage:m.needPage,
        needBranchPage:m.needBranchPage, stagedBytes:m.stagedBytes} : null,
      h3:{...m,refusal:Array.from(refusal)}};
  }
  globalThis.readH3Stats=snapshot;
  return {
    imports:{
      ...base,
      take_consumed_bytes:()=>{
        const expected=pfnConsumed;
        pfnConsumed=null;
        const consumed=replayLength ?? base.take_consumed_bytes();
        if (expected===null) return consumed;
        if (consumed!==expected) { ++pfnProof.mismatch; return consumed; }
        ++pfnProof.delivered;
        return 0x40000000|expected;
      },
      mode0_enabled() {
        const e=kernel();
        if (enabled && !checked) throw Error('H3 kernel not checked');
        if (enabled && !controlsReady) {
          if (Number(e.kwfex_abi10_frame_enable(+!!globalThis.h3FramePfn))!==1)
            throw Error('Cannot configure frame reuse');
          if (Number(e.kwfex_abi10_batch_recheck(+!!globalThis.h3Batch))!==1)
            throw Error('Cannot configure batch revalidation');
          if (Number(e.kwfex_abi10_write_policy(globalThis.h3WritePolicy))!==1)
            throw Error('Could not set write policy');
          if (Number(e.kwfex_abi10_cir_preval_set_enabled(1))!==1)
            throw Error('H3 prevalidation not enabled');
          if (Number(e.kwfex_abi10_cir_chain_set_enabled(config.chainMode))!==1)
            throw Error('H3 chain mode configuration failed');
          if (diagnostic !== 'diag-fresh' && Number(e.kwfex_abi10_cir_rebind_set_enabled(1))!==1)
            throw Error('H3 execution-page revalidation unavailable');
          if (config.ac && Number(e.kwfex_abi10_cir_anti_churn_set_enabled(1))!==1)
            throw Error('H3 anti-churn configuration failed');
          controlsReady=true;
        }
        return 1;
      },
      get_requested_branch_page() { const page=requestedPage; requestedPage=0n; return page; },
      compile_snapshot:compileSnapshot,
      compile_snapshot_2page:compileSnapshot2Page,
    },
    release() {
      if (!final) {
        if (pfnProof) {
          resetRequest();
          pfnProof.released=true;
        }
        if (coldGlobalMemo) {
          coldGlobalMemo.clear();
          const after=coldGlobalMemo.snapshot();
          if (after.entries || after.bytes || after.blockedEntries)
            throw Error('Cold global memo release failed');
          coldGlobalProof.released=true;
          delete globalThis.setColdGlobalPhase;
        }
        if (hot) {
          hot.clear();
          delete globalThis.beginH3HotAttribution;
          delete globalThis.finishH3HotAttribution;
        }
        fixed?.release();
        if (jitMemo) {
          jitMemo.clear();
          jitProof.released=true;
          if (boundaryProof) boundaryProof.released=true;
        }
        if (portable) {
          portable.clear();
          proof.released=true;
          if (warm) warm.released=true;
          delete globalThis.setPortablePhase;
        }
        if (memo) {
          const before=memo.snapshot();
          memo.clear();
          const after=memo.snapshot();
          if (after.entries || after.storageBytes) throw Error('CIR memo release failed');
          memoEvents.releasedEntries+=before.entries;
          memoEvents.releasedBytes+=before.storageBytes;
          memoEvents.released=true;
        }
        if (rolling) {
          const p=portable?.snapshot(), j=jitMemo?.snapshot(), c=coldGlobalMemo?.snapshot();
          if ((p && (p.entries || p.bytes || p.storageBytes || p.pageStorageBytes ||
                     p.pageRefs || p.pageFilledBytes)) ||
              (j && (j.entries || j.bytes || j.blockedEntries)) ||
              (c && (c.entries || c.bytes || c.blockedEntries)))
            throw Error('Rolling memo release failed');
          rolling.released=true;
        }
        final=snapshot();
        globalThis.readH3Stats=() => final;
      }
    },
    snapshot,
  };
}
