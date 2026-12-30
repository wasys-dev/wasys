// SPDX-License-Identifier: MIT
// CI adapter for the pinned Node H3 mode-3, memory32 experiment. The kernel
// owns the gate, draft authorization, execution revalidation and promotion.
import {readCirExecStats} from './cir-bridge.mjs';
import {createCirMemo} from './cir-memo.mjs';
import {createPortableCir} from './h3-portable.mjs';
import {createFixedPcMemo} from './h3-fixed-pc.mjs';
import {createRegionCoverage} from './h3-region-coverage.mjs';
import {createJitMemo,matchesJitBlock,isBoundaryJitRequest,isPfnJitRequest,isPfnFrameBlock,isAlignedFrameBlock} from './h3-jit-memo.mjs';

// Diagnostic only: retained AP input suffixes are never returned or used to
// authorize, select, or execute a translation. A bounded miss is not proof
// that an interior entry has never occurred.
function createApInteriorStore() {
  const maxRegions=4096, maxEntries=32768, maxBytes=8*1024*1024, maxBucket=16;
  const regions=new Set(), index=new Map();
  let entries=0, storageBytes=0;
  const counts={fresh:0,unseen:0,offsetOnly:0,sameFull:0,movedFull:0,
    sameBytesOtherConfig:0,movedBytesOtherConfig:0,sameOverlap:0,movedOverlap:0,
    storedRegions:0,duplicateEntries:0,evictedRegions:0,bucketEvictions:0,
    releasedEntries:0,releasedBytes:0,released:false};
  function remove(node) {
    const bucket=index.get(node.slot), region=node.region;
    bucket.delete(node);
    if (!bucket.size) index.delete(node.slot);
    region.nodes.delete(node);
    --entries;
    if (!region.nodes.size) {
      regions.delete(region);
      storageBytes-=region.bytes.length;
    }
  }
  function evict(region) {
    for (const node of Array.from(region.nodes)) remove(node);
    ++counts.evictedRegions;
  }
  // Compare against the original authorized snapshot starting at its real
  // interior entry. Never read past either snapshot or the original page.
  function overlap(node,bytes) {
    const old=node.region.bytes, n=Math.min(bytes.length,old.length-node.offset);
    if (n<1) return 0;
    for (let i=0;i<n;++i) if (bytes[i]!==old[node.offset+i]) return 0;
    return n;
  }
  function observe(pc,bytes,limit,pages,offsets,consumed) {
    ++counts.fresh;
    const slot=Number(pc&4095n), bucket=index.get(slot);
    let rank=0, same=false;
    if (bucket) for (const node of bucket) {
      const n=overlap(node,bytes);
      if (!n) continue;
      // Full means every byte of this request is covered by that same
      // snapshot; the compiler limits and memory geometry must also match.
      const r=n!==bytes.length ? 1 :
        node.region.limit===limit && node.region.pages===pages ? 3 : 2;
      const atSamePC=pc===node.region.pc+BigInt(node.offset);
      if (r>rank || (r===rank && atSamePC)) { rank=r; same=atSamePC; }
    }
    if (!rank) { ++counts.unseen; if (bucket) ++counts.offsetOnly; }
    else if (rank===3) { if (same) ++counts.sameFull; else ++counts.movedFull; }
    else if (rank===2) { if (same) ++counts.sameBytesOtherConfig; else ++counts.movedBytesOtherConfig; }
    else { if (same) ++counts.sameOverlap; else ++counts.movedOverlap; }

    if (!Array.isArray(offsets) || offsets.length<2 || offsets.length>256 ||
        offsets[0]!==0 || !Number.isSafeInteger(consumed) || consumed>bytes.length ||
        offsets.some((x,i)=>!Number.isSafeInteger(x) || x<0 || x>=consumed ||
          slot+x>=4096 || (i>0 && x<=offsets[i-1]))) return;
    const selected=[];
    for (const offset of offsets.slice(1)) {
      const old=index.get(slot+offset);
      let duplicate=false;
      if (old) for (const node of old) {
        const r=node.region;
        if (r.pc+BigInt(node.offset)===pc+BigInt(offset) &&
            r.limit===limit && r.pages===pages &&
            r.bytes.length-node.offset===bytes.length-offset &&
            overlap(node,bytes.subarray(offset))===bytes.length-offset) { duplicate=true; break; }
      }
      if (duplicate) ++counts.duplicateEntries;
      else selected.push(offset);
    }
    if (!selected.length) return;
    while (regions.size>=maxRegions || storageBytes+bytes.length>maxBytes ||
           entries+selected.length>maxEntries) evict(regions.values().next().value);
    const region={pc,limit,pages,bytes:new Uint8Array(bytes),nodes:new Set()};
    regions.add(region);
    storageBytes+=region.bytes.length;
    for (const offset of selected) {
      const slotKey=slot+offset;
      let b=index.get(slotKey);
      if (b && b.size>=maxBucket) {
        remove(b.values().next().value);
        ++counts.bucketEvictions;
        b=index.get(slotKey);
      }
      if (!b) { b=new Set(); index.set(slotKey,b); }
      const node={region,offset,slot:slotKey};
      b.add(node); region.nodes.add(node); ++entries;
    }
    ++counts.storedRegions;
  }
  function snapshot() { return {...counts,regions:regions.size,entries,storageBytes,maxRegions,maxEntries,maxBytes,maxBucket}; }
  function clear() {
    counts.releasedEntries+=entries; counts.releasedBytes+=storageBytes;
    index.clear(); regions.clear(); entries=0; storageBytes=0; counts.released=true;
  }
  return {observe,snapshot,clear};
}

// Trial-only. Compiler results do not authorize page access or new entries.
function readRegionEntries(compiler) {
  if (compiler.preRAColdControl(14,0n)!==0x524d0001n) throw Error('Missing FEX region metadata');
  const count=Number(compiler.preRAColdControl(12,0n));
  if (!Number.isInteger(count) || count<0 || count>256) throw Error('Invalid FEX member count');
  return Array.from({length:count},(_,i)=>Number(compiler.preRAColdControl(13,BigInt(i))));
}

const u32 = value => typeof value === 'bigint' ? Number(value) : Number(value) >>> 0;
const asPC = value => typeof value === 'bigint' ? value : BigInt(value);
const defaultOptions = Object.freeze({
  multiblock:true, tailChaining:true, hoistFastMem:true, inlineTlb:false, mem32Table32:true,
});
const kernelNames = [
  'set_enabled', 'rebind_set_enabled', 'anti_churn_set_enabled',
  'can_attempt', 'stage_draft', 'exec_stats', 'chain_set_enabled', 'chain_stats',
];

export function createH3Execution(mode, compiler, createImports, memory, kernelExports, requested) {
  // One policy per worker and module memo. Keep the CIR fallback ABI unchanged.
  const normalOptions=Object.freeze({...defaultOptions, hoistFastMem:true,
    inlineTlb:globalThis.h3CompilerAB===true});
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
  const coverageFlag=globalThis.h3RegionCoverage??false;
  if (typeof coverageFlag!=='boolean' || (coverageFlag && (!enabled || !globalThis.h3CompilerAB)))
    throw Error('Region coverage requires the candidate H3 compiler');
  const coverage=coverageFlag ? createRegionCoverage() : null;
  const stageFixedFlag=globalThis.h3StageFixedEntries??false;
  if (typeof stageFixedFlag!=='boolean' || (stageFixedFlag && (!enabled || !globalThis.h3CompilerAB ||
      typeof compiler.getUsedBranchPage!=='function' || compiler.preRAColdControl(14,0n)!==0x524d0001n)))
    throw Error('Fixed entry staging requires the candidate H3 compiler');
  const stageFixed=stageFixedFlag ? {regions:0,attempted:0,staged:0,rejected:0} : null;
  // Aligned mode leaves ordinary frame templates enabled when it falls back.
  // Pinning every multi-entry result would defeat that fallback.
  if ((stageFixed || coverage) &&
      compiler.preRAColdControl(15,globalThis.h3AlignedOrigin ? 0n : 1n)!==
        (globalThis.h3AlignedOrigin ? 0n : 1n))
    throw Error('No fixed region PC binding');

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
  const alignedOrigin=globalThis.h3AlignedOrigin??false;
  if (typeof alignedOrigin!=='boolean' || (alignedOrigin && (!frameBinding ||
      !stageFixed || !globalThis.h3PcMode)))
    throw Error('Aligned origins require frame JIT and entry staging');
  const alignedProof=alignedOrigin ? {priorRejected:0,stageSkipped:0,stageRejected:0,staged:0,
    replayStaged:0,verified:0,replayed:0,moved:0,sourceMovedReplayed:0,sourceMovedVerified:0,released:false} : null;
  const boundaryProof=boundary ? {lookups:0,hits:0,eligible:0,verified:0,replayed:0,
    rejected:0,stored:0,released:false} : null;
  const framePfn=globalThis.h3FramePfn??false;
  if (typeof framePfn!=='boolean' || (framePfn && (!frameBinding ||
      !['verify','replay'].includes(globalThis.h3PcMode) || typeof compiler.getUsedBranchPage!=='function')))
    throw Error('Frame PFN proof requires normal frame JIT memo');
  const pfnProof=framePfn ? {fresh:0,replayed:0,moved:0,memoCertified:0,
    delivered:0,mismatch:0,rejected:0,discarded:0,released:false} : null;
  const apInteriorFlag=globalThis.h3ApInteriorStore??false;
  if (typeof apInteriorFlag!=='boolean' || (apInteriorFlag && !alignedOrigin))
    throw Error('AP interior diagnostics require aligned origins');
  const apInteriorStore=apInteriorFlag ? createApInteriorStore() : null;
  let alignedReady=false;
  function bindFrame() {
    if (frameBinding && compiler.preRAColdControl(8,1n)!==1n)
      throw Error('Missing frame entry control');
    if (boundary && compiler.preRAColdControl(11,1n)!==1n)
      throw Error('Missing boundary frame entry control');
    if (alignedOrigin && !alignedReady) {
      if (compiler.preRAColdControl(16,1n)!==1n) throw Error('Missing aligned-origin control');
      alignedReady=true;
    }
  }
  // Configure the producer before any compilation, not at the next phase change.
  if (alignedOrigin) bindFrame();
  function alignedHit(hit,pc,bytes,limit,pages) {
    if (!alignedOrigin || !hit?.alignedOffsets) return true;
    const r=hit.alignedRequest;
    return !!r && r.pc===pc && r.bytes===bytes && r.limit===limit && r.pages===pages &&
      (r.originPC&4095n)===(pc&4095n);
  }
  // This instance contains only SB3 cold-decline blocks. The normal JIT memo
  // below is deliberately separate, even when both use the same compiler.
  const split=!!globalThis.h3Joint;
  if (split && (!coldGlobalMode || !globalThis.h3PcMode)) throw Error('Split requires both translation policies');
  const coldGlobalMemo=coldGlobalMode ? createJitMemo({frame:frameBinding,small:split,rebalance:split,alignedOrigin}) : null;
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
  const jitMemo=globalThis.h3PcMode ? createJitMemo({frame:frameBinding,boundary,storeShapeStats:!!globalThis.h3CompilerAB,room:split,pfn:framePfn,rebalance:split,alignedOrigin}) : null;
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
      if (stageFixed && typeof e.kwfex_abi10_stage_fixed_entry!=='function')
        throw Error('Missing fixed entry staging export');
      checked=true;
    }
    return e;
  }
  function copyResult(mem, output, capacity, countPtr, result) {
    if (result.needBranchPage!==undefined) {
      requestedPage=asPC(result.needBranchPage);
      ++m.needBranchPage;
      return 5;
    }
    if (result.needPage!==undefined) { ++m.needPage; return -1; }
    if (!result.block || result.block.byteLength>u32(capacity)) return 0;
    new Uint8Array(mem.buffer,u32(output),result.block.byteLength).set(result.block);
    new DataView(mem.buffer).setUint32(u32(countPtr),result.telemetry.decoded,true);
    return result.block.byteLength;
  }
  function copyAlignedResult(mem,output,countPtr,hit,pc) {
    const target=new Uint8Array(mem.buffer,u32(output),hit.blockLength);
    if (!jitMemo.copyAligned(hit,pc,target)) throw Error('Stale aligned replay');
    new DataView(mem.buffer).setUint32(u32(countPtr),hit.result.telemetry.decoded,true);
    return hit.blockLength;
  }
  function stagePortable(e,candidate,pc,mem,output,capacity) {
    if (candidate.cir.length>u32(capacity) || candidate.consumed<1 || candidate.consumed>256)
      return false;
    new Uint8Array(mem.buffer,u32(output),candidate.cir.length).set(candidate.cir);
    return Number(e.kwfex_abi10_cir_stage_draft(
      pc,candidate.consumed,output,candidate.cir.length))===1;
  }
  // The aligned compiler ABI is valid only for a complete, single-page
  // normal JIT request. Disabling it temporarily also restores ordinary fp
  // multi-entry output (control 15 remains off). Control 16 clears control 5,
  // so retain the just-produced proofs before restoring the mode.
  function compileLegacy(pc,bytes,limit,pages,options) {
    if (compiler.preRAColdControl(16,0n)!==0n) throw Error('Cannot suspend aligned origin');
    try {
      const result=compiler.compile(pc,bytes,limit,pages,options);
      return {result,portable:compiler.preRAColdControl(5),outcome:compiler.preRAColdControl(10)};
    } finally {
      if (compiler.preRAColdControl(16,1n)!==1n) throw Error('Cannot restore aligned origin');
    }
  }
  function stageOffsets(pc,decoded,consumed,offsets,replayed=false) {
    ++stageFixed.regions;
    const stage=kernel().kwfex_abi10_stage_fixed_entry;
    for (const offset of offsets.slice(1)) {
      const status=Number(stage(pc,decoded,consumed,offset));
      ++stageFixed.attempted;
      if (status===1) {
        ++stageFixed.staged;
        if (alignedProof) { ++alignedProof.staged; if (replayed) ++alignedProof.replayStaged; }
      } else if (status===0) { ++stageFixed.rejected; if (alignedProof) ++alignedProof.stageRejected; }
      else throw Error('Unexpected fixed entry stage status '+status);
    }
  }
  const region={built:0, blocks:0, multi:0, insns:0, bytes:0, wide:0, staged:0};
  function jit(mem, pc, bytes, limit, countPtr, output, capacity, branchPage, prior, normalPfn=true) {
    if (!m.jitCalls) console.log('H3_NORMAL_HELPERS',JSON.stringify(normalOptions));
    ++m.jitCalls;
    const options=branchPage===undefined ? normalOptions : {...normalOptions,branchPage};
    const pages=mem.buffer.byteLength/65536;
    // Only the single-page, fixed JIT policy is eligible. Explicitly staged
    // branch-page requests always go through the full two-page interface.
    const cacheable=jitMemo && branchPage===undefined && phase!=='idle';
    const crossing=boundary && cacheable && isBoundaryJitRequest(pc,bytes,limit);
    const pfnRequest=framePfn && normalPfn && branchPage===undefined &&
      isPfnJitRequest(pc,bytes,limit,pages);
    // A prior hit must be for this exact request. Never let a shortcut bypass
    // the aligned-origin check; on failure perform the normal lookup instead.
    if (prior && !alignedHit(prior,pc,bytes,limit,pages)) { ++alignedProof.priorRejected; prior=null; }
    const directAligned=alignedOrigin && normalPfn && branchPage===undefined;
    let hit=prior ?? (cacheable && (phase==='verify' || globalThis.h3FirstUse) &&
      jitMemo.lookup(pc,bytes,limit,pages,directAligned));
    if (hit && !alignedHit(hit,pc,bytes,limit,pages)) throw Error('Invalid aligned JIT hit');
    // A declined cold trial uses the legacy path. Do not let an ap hit bypass
    // the policy switch or poison its resident entry with an fp replacement.
    const rejectedAligned=!!(hit && hit.alignedOffsets && !normalPfn);
    if (rejectedAligned) hit=null;
    if (crossing && (phase==='verify' || globalThis.h3FirstUse)) {
      ++boundaryProof.lookups;
      if (hit) ++boundaryProof.hits;
    }
    // Only fp may receive a PFN receipt. An authenticated ap hit still uses
    // the ordinary install path and is staged with its exact root offset.
    if (hit && globalThis.h3PcMode==='replay' && (!pfnRequest || hit.pfnCertified || hit.alignedOffsets) &&
        (hit.blockLength ?? hit.result.block.length)<=u32(capacity)) {
      const size=hit.blockLength!==undefined ? copyAlignedResult(mem,output,countPtr,hit,pc) :
        copyResult(mem,output,capacity,countPtr,hit.result);
      if (size>0) {
        replayLength=hit.consumed;
        ++jitProof.replayed;
        if (alignedProof && hit.alignedOffsets) {
          ++alignedProof.replayed;
          if (hit.alignedRequest.originPC!==pc) { ++alignedProof.moved; ++alignedProof.sourceMovedReplayed; }
        }
        if (crossing) ++boundaryProof.replayed;
        if (hit.moved) ++jitProof.moved;
        // The entry list was captured only with a compiler-certified wafex.ap
        // result. The current lookup proved the full source and root offset.
        // Stage only after this result was copied; the kernel revalidates it.
        if (alignedOrigin && normalPfn && branchPage===undefined && hit.alignedOffsets) {
          if (isPfnJitRequest(pc,bytes,limit,pages))
            stageOffsets(pc,hit.result.telemetry.decoded,hit.consumed,hit.alignedOffsets,true);
          else ++alignedProof.stageSkipped;
        }
        if (pfnRequest && hit.pfnCertified && !hit.alignedOffsets) {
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
      return copyResult(mem,output,capacity,countPtr,priorFixed.result);
    }
    let legacy=null, result;
    if (alignedOrigin && (!normalPfn || branchPage!==undefined || !isPfnJitRequest(pc,bytes,limit,pages))) {
      legacy=compileLegacy(pc,bytes,limit,pages,options);
      result=legacy.result;
    } else {
      result=compiler.compile(pc,bytes,limit,pages,options);
      // An implicit branch-page request is never an aligned region.
      if (alignedOrigin && compiler.preRAColdControl(17)===1n &&
          (compiler.getUsedBranchPage()!==0n || compiler.preRAColdControl(10)!==7n ||
           result.coldDeclined!==undefined || result.needPage!==undefined ||
           result.needBranchPage!==undefined || result.coldIR!==undefined ||
           !isAlignedFrameBlock(result.block,pc))) {
        legacy=compileLegacy(pc,bytes,limit,pages,options);
        result=legacy.result;
      }
    }
    // Control 17 certifies this compilation's aligned frame, not just its tag.
    const alignedCertified=alignedOrigin && !legacy && normalPfn && branchPage===undefined &&
      compiler.preRAColdControl(17)===1n && compiler.preRAColdControl(10)===7n &&
      isAlignedFrameBlock(result.block,pc);
    const alignedOffsets=alignedCertified ? readRegionEntries(compiler) : null;
    // Only fresh, single-page normal JIT output is observed. No cache hit,
    // cold trial, or staged second page contributes a region.
    if (coverage && result.block && normalPfn && branchPage===undefined) {
      const consumed=Number(compiler.getLastDecodedBytes());
      const offsets=alignedOffsets ?? readRegionEntries(compiler);
      if (offsets.length>1 && !alignedCertified && ((legacy?.portable ?? compiler.preRAColdControl(5))!==0n ||
          ![1n,9n].includes(legacy?.outcome ?? compiler.preRAColdControl(10))))
        throw Error('Unproven interior origin');
      coverage.observe(pc,bytes,offsets,consumed);
    }
    if (result.block) {
      ++region.built;
      region.insns+=result.telemetry.decoded;
      region.blocks+=result.telemetry.blocks;
      region.bytes+=result.block.byteLength;
      if (result.telemetry.blocks>1) ++region.multi;
      if (result.telemetry.decoded>16) ++region.wide;
      if (branchPage) ++region.staged;
    }
    let pfnFresh=null;
    if (branchPage!==undefined) ++m[branchPage ? 'withBranch' : 'secondPage'];
    if (cacheable) {
      let eligible=!!result.block && result.block.length<=u32(capacity) &&
        ((legacy?.portable ?? compiler.preRAColdControl(5))===1n || alignedCertified) &&
        compiler.getUsedBranchPage()===0n;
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
        const n=Number(legacy?.outcome ?? compiler.preRAColdControl(10));
        ++refusal[n>=0 && n<31 ? n : 31];
      }
      if (!hit) ++m[eligible ? 'bound' : result.block ? 'plain' : 'unavailable'];
      if (hit) {
        if (!eligible || consumed!==hit.consumed ||
            result.telemetry.decoded!==hit.result.telemetry.decoded ||
            !(hit.blockLength!==undefined ? jitMemo.matchesAligned(hit,pc,result.block) :
              matchesJitBlock(result.block,hit.result.block,pc,hit.sourcePC,frameBinding,alignedOrigin)))
          throw Error('Relocated JIT disagrees with fresh compilation at '+pc.toString(16));
        ++jitProof.exact;
        if (alignedProof && hit.alignedOffsets) {
          ++alignedProof.verified;
          if (hit.alignedRequest.originPC!==pc) { ++alignedProof.moved; ++alignedProof.sourceMovedVerified; }
        }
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
      if (eligible && !rejectedAligned && (!alignedOrigin || normalPfn) && (phase==='record' || rollingWrite)) {
        const stored=jitMemo.remember(pc,bytes,limit,pages,{
          block:result.block,telemetry:{decoded:result.telemetry.decoded}},consumed,alignedCertified,alignedOffsets);
        if (rollingWrite && stored) ++rolling.jitWrites;
        if (crossing && stored) ++boundaryProof.stored;
      }
    }
    const size=copyResult(mem,output,capacity,countPtr,result);
    // Observe only fresh, successful ordinary JIT lowerings. AP roots
    // contribute their certified internal entries after classification.
    if (apInteriorStore && size>0 && normalPfn && branchPage===undefined &&
        result.coldDeclined===undefined && isPfnJitRequest(pc,bytes,limit,pages) &&
        (legacy?.portable ?? compiler.preRAColdControl(5))===0n && compiler.getUsedBranchPage()===0n) {
      const consumed=Number(compiler.getLastDecodedBytes());
      if (wholeBlock(result,consumed,bytes))
        apInteriorStore.observe(pc,bytes,limit,pages,alignedCertified ? alignedOffsets : null,consumed);
    }
    // Metadata is staged only after this fresh normal JIT was copied. The
    // kernel owns all later installation and execution authorization.
    if (stageFixed && size>0 && normalPfn && branchPage===undefined &&
        pc>0n && pc<(1n<<47n) && bytes.length<=4096-Number(pc&4095n) &&
        result.coldDeclined===undefined && compiler.getUsedBranchPage()===0n &&
        (legacy?.portable ?? compiler.preRAColdControl(5))===0n &&
        (alignedOrigin ? alignedCertified : compiler.preRAColdControl(10)===9n)) {
      const consumed=Number(compiler.getLastDecodedBytes()), decoded=result.telemetry?.decoded;
      if (wholeBlock(result,consumed,bytes) && Number.isSafeInteger(decoded) && decoded>0 && decoded<=limit) {
        const offsets=alignedOffsets ?? readRegionEntries(compiler);
        if (offsets.length && (offsets[0]!==0 || offsets.some((x,i)=>
          !Number.isSafeInteger(x) || x<0 || x>=consumed || (i>0 && x<=offsets[i-1]))))
          throw Error('Invalid fixed region entries');
        if (offsets.length>1 && alignedOrigin &&
            (!alignedReady || !isPfnJitRequest(pc,bytes,limit,pages) ||
             offsets.some(offset=>Number(pc&4095n)+offset>=4096))) ++alignedProof.stageSkipped;
        else if (offsets.length>1) stageOffsets(pc,decoded,consumed,offsets);
      }
    }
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
          const prior=jitMemo.lookup(pc,bytes,limit,pages,alignedOrigin);
          if (prior && !alignedHit(prior,pc,bytes,limit,pages)) ++alignedProof.priorRejected;
          else if (prior) {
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
            const size=copyResult(mem,output,capacity,countPtr,coldGlobalHit.result);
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
        const coldOptions={
          coldTrial:true, coldProbe:false, coldReadOnly:false,
          multiblock:false, tailChaining:config.coldSB===3, hoistFastMem:config.coldSB===3,
          inlineTlb:false, mem32Table32:true,
        };
        let cold=compiler.compile(pc,bytes,Math.min(32,limit),pages,coldOptions);
        // Cold fallback templates remain ordinary fp; never publish ap through
        // the cold-global or CIR paths. The usual single-block trial needs no
        // mode switch; recompile only if the compiler produced an ap.
        const legacyCold=alignedOrigin && compiler.preRAColdControl(17)===1n
          ? compileLegacy(pc,bytes,Math.min(32,limit),pages,coldOptions) : null;
        if (legacyCold) cold=legacyCold.result;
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
            (legacyCold?.portable ?? compiler.preRAColdControl(5))===1n;
          const consumed=Number(compiler.getLastDecodedBytes());
          if (eligible) ++coldGlobalProof.eligible;
          if (coldGlobalHit) {
            const expected=coldGlobalHit.result;
            if (!eligible || consumed!==coldGlobalHit.consumed ||
                cold.telemetry?.decoded!==expected.telemetry.decoded ||
                cold.rejectReason!==expected.rejectReason || cold.rejectOpName!==expected.rejectOpName ||
                !matchesJitBlock(cold.block,expected.block,pc,coldGlobalHit.sourcePC,frameBinding,alignedOrigin))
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
          const size=copyResult(mem,output,capacity,countPtr,cold);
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
    if (stageFixed) {
      const read=kernelExports().kwfex_abi10_fixed_entry_stats;
      if (typeof read!=='function') throw Error('Missing resident entry accounting');
      stageFixed.installed=Number(read(0));
      stageFixed.hints=Number(read(1));
      stageFixed.reused=Number(read(2));
    }
    const stats=readCirExecStats(kernelExports(),memory());
    const preRA=compiler.getPreRAColdStats();
    const memoStats=memo ? memo.snapshot() : null;
    const coldMemo=memoStats ? {...memoStats,...memoEvents,
      invalidations:memoStats.replacements} : null;
    return {mode, region:{...region}, regionCoverage:coverage ? coverage.snapshot() : null,
      ...(stageFixed ? {stageFixed:{...stageFixed}} : {}),
      ...(apInteriorStore ? {apInteriorStore:apInteriorStore.snapshot()} : {}),
      ...(alignedProof ? {alignedProof:{...alignedProof,ready:alignedReady}} : {}), config, normalJit:{inlineTlb:normalOptions.inlineTlb,hoistFastMem:normalOptions.hoistFastMem},
      calls:m.coldCalls+m.jitCalls-jitProof.replayed-m.fixedReplay, preRA, stats, linked:null, coldMemo,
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
        fixed?.release();
        if (apInteriorStore) {
          apInteriorStore.clear();
          const a=apInteriorStore.snapshot();
          if (a.regions || a.entries || a.storageBytes) throw Error('AP interior store release failed');
        }
        if (coverage) {
          coverage.clear();
          const c=coverage.snapshot();
          if (c.entries || c.storageBytes || c.nodes || c.indexedNodes)
            throw Error('Region coverage release failed');
        }
        if (jitMemo) {
          jitMemo.clear();
          jitProof.released=true;
          if (alignedProof) alignedProof.released=true;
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
