// SPDX-License-Identifier: MIT
// CI adapter for the pinned Node H3 mode-3, memory32 experiment. The kernel
// owns the gate, draft authorization, execution revalidation and promotion.
import {readCirExecStats} from './cir-bridge.mjs';
import {createCirMemo} from './cir-memo.mjs';
import {createPortableCir} from './h3-portable.mjs';
import {createJitMemo,matchesJitBlock} from './h3-jit-memo.mjs';

const u32 = value => typeof value === 'bigint' ? Number(value) : Number(value) >>> 0;
const asPC = value => typeof value === 'bigint' ? value : BigInt(value);
const normalOptions = Object.freeze({
  multiblock:true, tailChaining:true, hoistFastMem:true, inlineTlb:false, mem32Table32:true,
});
const kernelNames = [
  'set_enabled', 'rebind_set_enabled', 'anti_churn_set_enabled',
  'can_attempt', 'stage_draft', 'exec_stats', 'chain_set_enabled', 'chain_stats',
];

// Diagnostic wall clock for three command windows. Nested spans are charged
// exclusively; time outside these JS boundaries remains unattributed.
function createWorkerSliceClock() {
  const names=['jitLookup','jitRelocate','coldLookup','coldRelocate',
    'freshJit','freshCold','cirStage','moduleInstall'];
  const ms=Object.fromEntries(names.map(n=>[n,0]));
  const calls=Object.fromEntries(names.map(n=>[n,0]));
  const calibrationStart=performance.now();
  let last=calibrationStart, minStep=Infinity;
  for (let i=0;i<8192;++i) {
    const now=performance.now(), delta=now-last;
    if (delta>0 && delta<minStep) minStep=delta;
    last=now;
  }
  const clockInfo={minStepMs:Number.isFinite(minStep)?minStep:null,
    readLoopMs:(performance.now()-calibrationStart)/8192};
  let active=null, lastTick=0, round=null, pending=null, roundStart=0, tail='';
  let completed=0, workerWallMs=0, timerReads=0;
  function start(name) {
    if (round===null) return null;
    const now=performance.now(); ++timerReads;
    if (active!==null) ms[active]+=now-lastTick;
    const previous=active;
    active=name; lastTick=now; ++calls[name];
    return previous;
  }
  function stop(previous) {
    // null is also the previous state for a top-level span. Outside a
    // command no span is opened, so use run's round check for that case.
    const now=performance.now(); ++timerReads;
    ms[active]+=now-lastTick;
    active=previous; lastTick=now;
  }
  function run(name,receiver,fn,...args) {
    if (round===null) return fn.apply(receiver,args);
    const previous=start(name);
    try { return fn.apply(receiver,args); }
    finally { stop(previous); }
  }
  function armRound(index) {
    if (!Number.isSafeInteger(index) || index!==completed || index>2 ||
        round!==null || pending!==null || active!==null) throw Error('Invalid H3 worker timing boundary');
    pending=index;
  }
  function input(value) {
    // The terminal sends Enter separately from the command text. Start at
    // the actual Worker input, excluding the Playwright round trip.
    if (pending!==null && (value==='\r' || value==='\n')) {
      round=pending; pending=null; tail=''; roundStart=performance.now(); ++timerReads;
    }
  }
  function output(part) {
    if (round===null) return;
    const text=tail+part;
    if (!text.includes('GOOD'+round)) { tail=text.slice(-16); return; }
    if (active!==null) throw Error('H3 worker timing ended inside a span');
    workerWallMs+=performance.now()-roundStart; ++timerReads;
    ++completed; round=null; tail='';
  }
  function snapshot() {
    if (active!==null || round!==null || pending!==null) throw Error('H3 worker timing sampled inside a round');
    const coveredMs=Object.values(ms).reduce((a,b)=>a+b,0);
    return {completed,workerWallMs,coveredMs,unexplainedMs:workerWallMs-coveredMs,
      ms:{...ms},calls:{...calls},timerReads,clockInfo,
      moduleInstallAvailable:globalThis.h3InstallSliceAvailable===true,
      beforeClockInstalls:globalThis.h3InstallSliceBeforeClock?.()??0};
  }
  return {run,armRound,input,output,snapshot};
}

export function createH3Execution(mode, compiler, createImports, memory, kernelExports, requested) {
  const enabled=requested!==null;
  if (enabled ? mode!=='hybrid' : mode!=='jit') throw Error('Invalid H3 execution mode');
  if (enabled && (!requested || ![2,3].includes(requested.coldSB) ||
      ![0,1].includes(requested.ac) || ![16,32,64,128,256].includes(requested.threshold) ||
      ![0,1,2].includes(requested.chainMode ?? 0)))
    throw Error('Invalid H3 cold policy');
  const config=enabled ? Object.freeze({
    coldSB:requested.coldSB, ac:requested.ac, threshold:requested.threshold,
    chainMode:requested.chainMode ?? 0,
  }) : null;
  if (typeof compiler.preRAColdControl!=='function' ||
      typeof compiler.getPreRAColdStats!=='function') throw Error('Missing H3 compiler controls');

  const timingFlag=globalThis.h3WorkerSlices??false;
  if (typeof timingFlag!=='boolean') throw Error('Invalid H3 worker slices flag');
  const timing=timingFlag ? createWorkerSliceClock() : null;
  if (timing) {
    if (globalThis.h3WorkerSliceClock) throw Error('Duplicate H3 worker slice clock');
    globalThis.h3WorkerSliceClock=timing;
  }
  const base=createImports(compiler, memory);
  if (globalThis.h3CirMemo!==undefined && typeof globalThis.h3CirMemo!=='boolean')
    throw Error('Invalid H3 CIR memo flag');
  if (!enabled && globalThis.h3CirMemo===true) throw Error('CIR memo requires H3');
  // One memo per VM and immutable compile policy. The SDK key additionally
  // checks the exact PC, all input bytes, cold instruction limit and pages.
  const memo=enabled && globalThis.h3CirMemo===true
    ? createCirMemo({expanded:true,segmented:true}) : null;
  const portable=globalThis.h3Portable ?
    createPortableCir({timing,contentSets:globalThis.h3ContentSets,maxBytes:globalThis.h3MaxMiB*1024*1024,maxEntries:globalThis.pageWindows ? 65536 : globalThis.h3MaxMiB*1024,pageWindows:globalThis.pageWindows,allowRel32:globalThis.h3Rel32}) : null;
  const warmMode=globalThis.h3WarmRecord??null;
  if (warmMode!==null && (!['verify','replay'].includes(warmMode) || !portable))
    throw Error('Invalid H3 warm record mode');
  const warm=warmMode ? {lookups:0,hits:0,verified:0,mismatched:0,different:0,
    bodyDifferent:0,replayed:0,stageRejected:0,released:false} : null;
  const proof={verified:0, mismatched:0, different:0, bodyDifferent:0, bodyEligible:0, maskEligible:0, released:false,
    replayed:0, replayRejected:0};
  let phase='idle';
  const reasons = Object.create(null);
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
  // This instance contains only SB3 cold-decline blocks. The normal JIT memo
  // below is deliberately separate, even when both use the same compiler.
  const coldGlobalMemo=coldGlobalMode ? createJitMemo({frame:frameBinding,timing,sliceKind:'cold'}) : null;
  const coldGlobalProof=coldGlobalMemo ? {eligible:0,exact:0,moved:0,replayed:0,
    capacityFallbacks:0,released:false} : null;
  let coldGlobalPhase='idle';
  if (coldGlobalMemo) globalThis.setColdGlobalPhase=next=>{
    if (coldGlobalPhase==='idle' && next==='record') {
      // Binding must be enabled before the first recorded cold trial.
      if (compiler.preRAColdControl(4,1n)!==1n) throw Error('No cold global PC binding');
      if (compiler.preRAColdControl(6,1n)!==1n || (coldGlobalMode==='verify' && compiler.preRAColdControl(7,1n)!==1n))
        throw Error('Missing cold entry control');
      if (globalThis.h3Prefix && compiler.preRAColdControl(9,1n)!==1n)
        throw Error('Missing early prefix support');
      if (frameBinding && compiler.preRAColdControl(8,1n)!==1n)
        throw Error('Missing frame entry control');
      coldGlobalPhase=next;
    } else if (coldGlobalPhase==='record' && next==='verify') coldGlobalPhase=next;
    else throw Error('Unexpected cold global phase '+coldGlobalPhase+' -> '+next);
  };
  const jitMemo=globalThis.h3PcMode ? createJitMemo({frame:frameBinding,timing}) : null;
  const rollingFlag=globalThis.h3Rolling??false;
  if (typeof rollingFlag!=='boolean' || (rollingFlag && (!enabled || globalThis.h3Diagnostic ||
      (!portable && !coldGlobalMemo && !jitMemo) || (jitMemo && !portable))))
    throw Error('Invalid H3 rolling mode');
  const rolling=rollingFlag ? {cirWrites:0,jitWrites:0,coldWrites:0,released:false} : null;
  const jitProof={inherited:0,inheritedMoved:0,eligible:0,exact:0,moved:0,replayed:0,released:false};
  let replayLength=null;
  if (portable) {
    if (!enabled || memo || globalThis.h3Diagnostic || config.coldSB!==3)
      throw Error('Unexpected relocation policy');
    globalThis.setPortablePhase=next=>{
      if ((phase==='idle' && next==='record') || (phase==='record' && next==='verify')) phase=next;
      else throw Error('Unexpected phase transition '+phase+' -> '+next);
      // The default verify phase is read only. Rolling mode keeps the same
      // bounded LRU live; only fresh, fully accepted results may be added.
      if (next==="verify" && !rolling) portable.freeze();
      if (jitMemo && next==='record') {
        if (compiler.preRAColdControl(4,1n)!==1n) throw Error('No PC binding control');
        if (frameBinding && compiler.preRAColdControl(8,1n)!==1n)
          throw Error('Missing frame entry control');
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
  function stageDraftRaw(e,pc,consumed,mem,output,cir) {
    new Uint8Array(mem.buffer,u32(output),cir.length).set(cir);
    return Number(e.kwfex_abi10_cir_stage_draft(pc,consumed,output,cir.length));
  }
  function stageDraft(e,pc,consumed,mem,output,cir) {
    return timing ? timing.run('cirStage',null,stageDraftRaw,e,pc,consumed,mem,output,cir) :
      stageDraftRaw(e,pc,consumed,mem,output,cir);
  }
  function stagePortable(e,candidate,pc,mem,output,capacity) {
    if (candidate.cir.length>u32(capacity) || candidate.consumed<1 || candidate.consumed>256)
      return false;
    return stageDraft(e,pc,candidate.consumed,mem,output,candidate.cir)===1;
  }
  function jit(mem, pc, bytes, limit, countPtr, output, capacity, branchPage, prior) {
    ++m.jitCalls;
    const options=branchPage===undefined ? normalOptions : {...normalOptions,branchPage};
    const pages=mem.buffer.byteLength/65536;
    // Only the single-page, fixed JIT policy is eligible. Explicitly staged
    // branch-page requests always go through the full two-page interface.
    const cacheable=jitMemo && branchPage===undefined && phase!=='idle';
    const hit=prior ?? (cacheable && phase==='verify' && (timing
      ? timing.run('jitLookup',null,jitMemo.lookup,pc,bytes,limit,pages) : jitMemo.lookup(pc,bytes,limit,pages)));
    if (hit && globalThis.h3PcMode==='replay' && hit.result.block.length<=u32(capacity)) {
      replayLength=hit.consumed;
      ++jitProof.replayed;
      if (hit.moved) ++jitProof.moved;
      return copyResult(mem,output,capacity,countPtr,hit.result);
    }
    const result=timing ? timing.run('freshJit',compiler,compiler.compile,pc,bytes,limit,pages,options) :
      compiler.compile(pc,bytes,limit,pages,options);
    if (cacheable) {
      const eligible=!!result.block && result.block.length<=u32(capacity) &&
        compiler.preRAColdControl(5)===1n && compiler.getUsedBranchPage()===0n;
      if (eligible) ++jitProof.eligible;
      const consumed=compiler.getLastDecodedBytes();
      if (hit) {
        if (!eligible || consumed!==hit.consumed ||
            result.telemetry.decoded!==hit.result.telemetry.decoded ||
            !matchesJitBlock(result.block,hit.result.block,pc,hit.sourcePC,frameBinding))
          throw Error('Relocated JIT disagrees with fresh compilation at '+pc.toString(16));
        ++jitProof.exact;
        if (hit.moved) ++jitProof.moved;
      }
      const rollingWrite=rolling && phase==='verify' && !hit && result.coldDeclined!==true &&
        rollingRequest(pc,bytes,limit,pages) && wholeBlock(result,consumed,bytes);
      if (eligible && (phase==='record' || rollingWrite)) {
        const stored=jitMemo.remember(pc,bytes,limit,pages,{
          block:result.block,telemetry:{decoded:result.telemetry.decoded}},consumed);
        if (rollingWrite && stored) ++rolling.jitWrites;
      }
    }
    return copyResult(mem,output,capacity,countPtr,result);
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
    replayLength=null;
    requestedPage=0n;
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
        configured=true;
      }
      if (Number(e.kwfex_abi10_cir_can_attempt(pc))!==0) {
        // A previously promoted translation is a better heat hint than
        // starting a new counter at zero. Only the ordinary single-page JIT
        // memo participates. The separate cold fallback namespace is not a
        // promotion. Inputs include the exact bytes, limit and page geometry.
        // The kernel still installs and authorizes the returned block afresh.
        if (globalThis.h3InheritHot && jitMemo && phase==='verify') {
          const prior=timing ? timing.run('jitLookup',null,jitMemo.lookup,pc,bytes,limit,pages) :
            jitMemo.lookup(pc,bytes,limit,pages);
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
          const hit=timing ? timing.run('coldLookup',null,memo.lookup,pc,bytes,coldLimit,pages) :
            memo.lookup(pc,bytes,coldLimit,pages);
          if (hit) {
            if (validMemo(hit,pc,bytes,coldLimit,capacity)) {
              // The same kernel stage and subsequent execution authorization
              // are required on every hit. No cached permission is retained.
              if (stageDraft(e,pc,hit.consumedBytes,mem,output,hit.cir)===1) {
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
        const candidate=phase==='verify' && (timing
          ? timing.run('coldLookup',null,portable.lookup,pc,bytes,coldLimit,pages)
          : portable.lookup(pc,bytes,coldLimit,pages));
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
        const coldGlobalHit=coldGlobalMemo && coldGlobalPhase==='verify' && !candidate && !fromMemo
          ? (timing ? timing.run('coldLookup',null,coldGlobalMemo.lookup,pc,bytes,limit,pages)
            : coldGlobalMemo.lookup(pc,bytes,limit,pages)) : null;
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
          warmCandidate=timing ? timing.run('coldLookup',null,portable.lookupRecord,pc,bytes,coldLimit,pages) :
            portable.lookupRecord(pc,bytes,coldLimit,pages);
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
        const cold=timing ? timing.run('freshCold',compiler,compiler.compile,pc,bytes,coldLimit,pages,coldOptions) :
          compiler.compile(pc,bytes,coldLimit,pages,coldOptions);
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
            if (stageDraft(e,pc,guestLen,mem,output,cold.coldIR)===1) {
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
        if (cold.coldDeclined) ++m.declined;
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
    return jit(mem,pc,bytes,limit,countPtr,output,capacity);
  }
  function compileSnapshot2Page(pcArg,p1Ptr,p1Len,p2BaseArg,p2Ptr,p2Len,
      countPtr,output,capacity,maxInstructions,flags) {
    replayLength=null;
    requestedPage=0n;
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
    return {mode, config, calls:m.coldCalls+m.jitCalls-jitProof.replayed, preRA, stats, linked:null, coldMemo,
      rolling:rolling ? {...rolling,phase,coldGlobalPhase} : null,
      jitProof:jitMemo ? {...jitMemo.snapshot(),...jitProof} : null,
      reasons:{...reasons},coldGlobal:coldGlobalMemo ? {...coldGlobalMemo.snapshot(),...coldGlobalProof} : null,
      portable:portable ? {...portable.snapshot(),...proof} : null,
      early:globalThis.h3Prefix ? compiler.earlyPrefixCount() : 0,
      warmRecord:warm ? {...warm} : null,
      cold:enabled ? {compileCalls:m.coldCalls, attempts:m.attempts, hits:m.staged,
        fallbacks:m.fallbacks, declined:m.declined, gateRejected:m.gateRejected,
        stageRejected:m.stageRejected, tooLarge:m.tooLarge, directBlocks:m.directBlocks, needPage:m.needPage,
        needBranchPage:m.needBranchPage, stagedBytes:m.stagedBytes} : null,
      h3:{...m,slices:timing ? timing.snapshot() : null}};
  }
  globalThis.readH3Stats=snapshot;
  return {
    imports:{
      ...base,
      take_consumed_bytes:()=>replayLength ?? base.take_consumed_bytes(),
      mode0_enabled() {
        const e=kernel();
        if (enabled && !checked) throw Error('H3 kernel not checked');
        if (enabled && !controlsReady) {
          if (Number(e.kwfex_abi10_write_policy(globalThis.h3WritePolicy))!==1)
            throw Error('Write policy not enabled');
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
        if (coldGlobalMemo) {
          coldGlobalMemo.clear();
          const after=coldGlobalMemo.snapshot();
          if (after.entries || after.bytes || after.blockedEntries)
            throw Error('Cold global memo release failed');
          coldGlobalProof.released=true;
          delete globalThis.setColdGlobalPhase;
        }
        if (jitMemo) {
          jitMemo.clear();
          jitProof.released=true;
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
        if (timing) delete globalThis.h3WorkerSliceClock;
        globalThis.readH3Stats=() => final;
      }
    },
    snapshot,
  };
}
