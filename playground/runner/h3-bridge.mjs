// SPDX-License-Identifier: MIT
// CI adapter for the pinned Node H3 mode-3, memory32 experiment. The kernel
// owns the gate, draft authorization, execution revalidation and promotion.
import {readCirExecStats} from './cir-bridge.mjs';
import {createCirMemo} from './cir-memo.mjs';
import {createPortableCir} from './h3-portable.mjs';

// CI census of successful slot installations, not compiler requests or CIR drafts.
// The callback has no guest PID. Windows are shell / Python launch intervals;
// they are not proof of a shared guest address space.
function createJitCensus(readInstalled) {
  const sources=['sb3-decline','sb3-other','jit','branch-page'];
  const windows=['boot','python0','python1','python2','shutdown'];
  const stages=['shell','python0','python1','python2','exit'];
  const fields=['offered','installed','notInstalled','ambiguous','unsupported','untracked',
    'samePC','diffPC','sameWindowSamePC','sameWindowDiffPC','priorWindowSamePC','priorWindowDiffPC'];
  const maxEntries=32768, maxBytes=32*1024*1024, maxBucket=8;
  const zero=()=>Object.fromEntries(fields.map(k=>[k,0]));
  const bySource=Object.fromEntries(sources.map(s=>[s,zero()]));
  const byWindow=Object.fromEntries(windows.map(w=>[w,Object.fromEntries(sources.map(s=>[s,zero()]))]));
  const totals=zero(), reasons={};
  const buckets=new Map(), records=new Map();
  let held=0, window=0, stage=0, last=null, pending=null, closed=false;
  let evictions=0, unattributedInstalls=0;

  function inc(source,w,k) {
    ++totals[k]; ++bySource[source][k]; ++byWindow[windows[w]][source][k];
  }
  function reason(k) { reasons[k]=(reasons[k]??0)+1; }
  function equal(a,b) {
    if (a.length!==b.length) return false;
    for (let i=0;i<a.length;++i) if (a[i]!==b[i]) return false;
    return true;
  }
  function prepare(x) {
    const {pc,bytes,limit,pages,decoded,consumed,page2,usedPage,span}=x;
    if (typeof pc!=='bigint' || pc<=0n || pc>=(1n<<47n) ||
        !(bytes instanceof Uint8Array) || !bytes.length ||
        !Number.isSafeInteger(limit) || limit<1 || limit>64 ||
        !Number.isSafeInteger(pages) || pages<1 || pages>262144) return 'shape';
    const offset=Number(pc&4095n);
    if (bytes.length>4096-offset) return 'primary-cross-page';
    if (!Number.isSafeInteger(decoded) || decoded<1 || decoded>limit ||
        !Number.isSafeInteger(consumed) || consumed<1 || consumed>bytes.length) return 'decode';
    if (typeof usedPage!=='bigint' || !span ||
        !Number.isSafeInteger(span.minOffset) || !Number.isSafeInteger(span.length) ||
        span.minOffset<0 || span.length<0) return 'branch';
    if (page2 && (typeof page2.base!=='bigint' || page2.base<=0n ||
        page2.base>=(1n<<47n) || (page2.base&4095n)!==0n ||
        (page2.base>>12n)===(pc>>12n) || !(page2.bytes instanceof Uint8Array) ||
        !page2.bytes.length || page2.bytes.length>4096)) return 'branch';
    if (usedPage!==0n ? (!page2 || usedPage!==page2.base || !span.length ||
        span.minOffset+span.length>page2.bytes.length) : (span.minOffset!==0 || span.length!==0))
      return 'branch';
    // Hashes only choose a bucket. Every byte in both supplied snapshots is
    // compared below, including unused tails; lengths and relative page base
    // are part of the key. This deliberately misses some equivalent blocks.
    let h1=2166136261, h2=0x6d2b79f5;
    const hash=b=>{ for (let i=0;i<b.length;++i) {
      h1=Math.imul(h1^b[i],16777619)>>>0;
      h2=Math.imul(h2^b[i],0x85ebca6b)>>>0;
    }};
    hash(bytes); if (page2) hash(page2.bytes);
    const key=[offset,limit,pages,decoded,consumed,bytes.length,
      page2 ? (page2.base-(pc&~4095n)).toString() : '-',
      page2?.bytes.length??0,usedPage!==0n?1:0,span.minOffset,span.length,h1,h2].join(':');
    return {key,pc,bytes,second:page2?.bytes??null,size:bytes.length+(page2?.bytes.length??0)};
  }
  function remove(record) {
    const g=record.group;
    records.delete(record);
    g.pcs.delete(record.pc);
    if (record.lastWindow===g.window) --g.windowCount;
    if (record.firstWindow<g.window) --g.oldCount;
    ++evictions;
    if (g.pcs.size) return;
    const bucket=buckets.get(g.key);
    bucket.splice(bucket.indexOf(g),1);
    if (!bucket.length) buckets.delete(g.key);
    held-=g.size;
  }
  function remember(event) {
    const {source,w,input}=event;
    inc(source,w,'installed');
    if (typeof input==='string') {
      inc(source,w,'unsupported'); reason(input); return;
    }
    const {key,pc,bytes,second,size}=input;
    let bucket=buckets.get(key);
    let g=bucket?.find(e=>equal(e.bytes,bytes) &&
      (second ? e.second!==null && equal(e.second,second) : e.second===null));
    if (g && g.window!==w) {
      g.window=w; g.windowCount=0; g.oldCount=g.pcs.size;
    }
    const rec=g?.pcs.get(pc);
    const sameNow=!!rec && rec.lastWindow===w;
    const sameBefore=!!rec && rec.firstWindow<w;
    if (rec) inc(source,w,'samePC');
    if (g && g.pcs.size>(rec?1:0)) inc(source,w,'diffPC');
    if (sameNow) inc(source,w,'sameWindowSamePC');
    if (g && g.windowCount>(sameNow?1:0)) inc(source,w,'sameWindowDiffPC');
    if (sameBefore) inc(source,w,'priorWindowSamePC');
    if (g && g.oldCount>(sameBefore?1:0)) inc(source,w,'priorWindowDiffPC');
    if (rec) {
      if (!sameNow) { rec.lastWindow=w; ++g.windowCount; }
      return;
    }
    if (!g && bucket && bucket.length>=maxBucket) {
      inc(source,w,'untracked'); reason('hash-bucket'); return;
    }
    while (records.size>=maxEntries || held+(g?0:size)>maxBytes) {
      const oldest=records.keys().next().value;
      if (!oldest) { inc(source,w,'untracked'); reason('budget'); return; }
      const oldGroup=oldest.group;
      remove(oldest);
      if (g===oldGroup && !g.pcs.size) g=null;
    }
    if (!g) {
      bucket=buckets.get(key);
      if (!bucket) { bucket=[]; buckets.set(key,bucket); }
      g={key,bytes:new Uint8Array(bytes),second:second?new Uint8Array(second):null,
        size,pcs:new Map(),window:w,windowCount:0,oldCount:0};
      bucket.push(g); held+=size;
    }
    const entry={pc,group:g,firstWindow:w,lastWindow:w};
    g.pcs.set(pc,entry); ++g.windowCount;
    records.set(entry,true);
  }
  function sync() {
    const n=readInstalled();
    if (!Number.isSafeInteger(n) || n<0 || (last!==null && n<last))
      throw Error('Invalid H3 slot installation counter');
    if (last!==null) {
      const delta=n-last;
      if (pending && delta===1) remember(pending);
      else {
        if (pending) inc(pending.source,pending.w,delta===0?'notInstalled':'ambiguous');
        unattributedInstalls+=delta;
      }
    }
    last=n; pending=null;
  }
  function offer(source,x) {
    if (closed || !sources.includes(source)) throw Error('Invalid H3 census offer');
    sync();
    inc(source,window,'offered');
    pending={source,w:window,input:prepare(x)};
  }
  function advance(name) {
    if (closed || stages[stage++]!==name) throw Error('Invalid H3 census window '+name);
    sync();
    if (name!=='exit') ++window;
  }
  function snapshot() {
    if (!closed) sync();
    const copy=o=>Object.fromEntries(Object.entries(o).map(([k,v])=>[k,{...v}]));
    return {scope:'launch-windows-not-guest-pids',released:closed,pending:!!pending,
      entries:records.size,bytes:held,maxEntries,maxBytes,evictions,unattributedInstalls,
      totals:{...totals},reasons:{...reasons},bySource:copy(bySource),
      byWindow:Object.fromEntries(windows.map(w=>[w,copy(byWindow[w])]))};
  }
  function close() {
    if (closed) return;
    advance('exit');
    sync(); records.clear(); buckets.clear(); held=0; closed=true;
  }
  return {offer,advance,snapshot,close};
}

const u32 = value => typeof value === 'bigint' ? Number(value) : Number(value) >>> 0;
const asPC = value => typeof value === 'bigint' ? value : BigInt(value);
const normalOptions = Object.freeze({
  multiblock:true, tailChaining:true, hoistFastMem:true, inlineTlb:false, mem32Table32:true,
});
const kernelNames = [
  'set_enabled', 'rebind_set_enabled', 'anti_churn_set_enabled',
  'can_attempt', 'stage_draft', 'exec_stats',
];

export function createH3Execution(mode, compiler, createImports, memory, kernelExports, requested) {
  const enabled=requested!==null;
  if (enabled ? mode!=='hybrid' : mode!=='jit') throw Error('Invalid H3 execution mode');
  if (enabled && (!requested || ![2,3].includes(requested.coldSB) ||
      ![0,1].includes(requested.ac) || ![16,32,64].includes(requested.threshold)))
    throw Error('H3 requires coldSB=2/3, ac=0/1, threshold=16/32/64');
  const config=enabled ? Object.freeze({
    coldSB:requested.coldSB, ac:requested.ac, threshold:requested.threshold,
  }) : null;
  if (typeof compiler.preRAColdControl!=='function' ||
      typeof compiler.getPreRAColdStats!=='function') throw Error('Missing H3 compiler controls');

  // Opt-in only: set h3JitCensus in the worker before runtimePair().
  if (globalThis.h3JitCensus!==undefined && typeof globalThis.h3JitCensus!=='boolean')
    throw Error('Invalid H3 census flag');
  if (globalThis.h3JitCensus && (!enabled || config.coldSB!==3 ||
      globalThis.h3Portable || globalThis.h3CirMemo || globalThis.h3Diagnostic))
    throw Error('H3 census requires the plain SB3 experiment');
  function installedSlots() {
    const e=kernelExports(), mem=memory();
    if (typeof e?.kwfex_abi10_backend_stats!=='function' || !mem)
      throw Error('Missing H3 slot statistics');
    const ptr=Number(e.kwfex_abi10_backend_stats());
    return Number(new DataView(mem.buffer,ptr+7*8,8).getBigUint64(0,true));
  }
  const census=globalThis.h3JitCensus ? createJitCensus(installedSlots) : null;
  if (census) {
    if (globalThis.markH3JitCensus) throw Error('H3 census already active');
    globalThis.markH3JitCensus=census.advance;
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
    createPortableCir({maxBytes:32*1024*1024,maxEntries:32768}) : null;
  const proof={verified:0, mismatched:0, different:0, maskEligible:0, released:false,
    replayed:0, replayRejected:0};
  let phase='idle';
  if (portable) {
    if (!enabled || memo || globalThis.h3Diagnostic || config.coldSB!==3)
      throw Error('Unexpected relocation policy');
    globalThis.setPortablePhase=next=>{
      if ((phase==='idle' && next==='record') || (phase==='record' && next==='verify')) phase=next;
      else throw Error('Unexpected phase transition '+phase+' -> '+next);
    };
  }
  function compareFresh(candidate,pc,cold) {
    const expected=candidate.cir, actual=cold.coldIR;
    const mask=compiler.coldMask(), consumed=Number(compiler.getLastDecodedBytes());
    const diff=actual ? expected.findIndex((v,i)=>actual[i]!==v) : -1;
    if (actual?.length!==expected.length || diff!==-1 ||
        mask!==candidate.mask || consumed!==candidate.consumed) {
      if (!proof.mismatched++) console.error('H3_MISMATCH '+JSON.stringify({
        pc:pc.toString(16),source:candidate.sourcePC.toString(16),diff,mask,consumed,
        priorMask:candidate.mask,priorBytes:candidate.consumed,
        expected:expected.length,actual:actual?.length,old:expected[diff],now:actual?.[diff],
      }));
    } else {
      ++proof.verified;
      if (candidate.sourcePC!==pc) ++proof.different;
    }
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
  function copyResult(mem, output, capacity, countPtr, result, origin) {
    if (result.needBranchPage!==undefined) {
      requestedPage=asPC(result.needBranchPage);
      ++m.needBranchPage;
      return 5;
    }
    if (result.needPage!==undefined) { ++m.needPage; return -1; }
    if (!result.block || result.block.byteLength>u32(capacity)) return 0;
    new Uint8Array(mem.buffer,u32(output),result.block.byteLength).set(result.block);
    new DataView(mem.buffer).setUint32(u32(countPtr),result.telemetry.decoded,true);
    if (census) {
      const branch=origin.source==='branch-page';
      census.offer(origin.source,{...origin,decoded:result.telemetry.decoded,
        consumed:compiler.getLastDecodedBytes(),
        usedPage:branch ? compiler.getUsedBranchPage() : 0n,
        span:branch ? compiler.getBranchPageSpan() : {minOffset:0,length:0}});
    }
    return result.block.byteLength;
  }
  function jit(mem, pc, bytes, limit, countPtr, output, capacity, branchPage, page2=null, source='jit') {
    ++m.jitCalls;
    const options=branchPage===undefined ? normalOptions : {...normalOptions,branchPage};
    const pages=mem.buffer.byteLength/65536;
    const result=compiler.compile(pc,bytes,limit,pages,options);
    return copyResult(mem,output,capacity,countPtr,result,
      census ? {source,pc,bytes,limit,pages,page2} : null);
  }
  function compileSnapshot(pcArg, ptr, length, countPtr, output, capacity, maxInstructions) {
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
          if (candidate.cir.length<=u32(capacity) && candidate.consumed<=256) {
            new Uint8Array(mem.buffer,u32(output),candidate.cir.length).set(candidate.cir);
            if (Number(e.kwfex_abi10_cir_stage_draft(
                pc,candidate.consumed,output,candidate.cir.length))===1) {
              ++m.staged;
              m.stagedBytes+=candidate.cir.length;
              ++proof.replayed;
              if (candidate.sourcePC!==pc) ++proof.different;
              return -5;
            }
          }
          ++proof.replayRejected;
        }
        ++m.coldCalls;
        // SB3 retains the normal tail/hoist options in its single-block
        // trial. SB2 emits a provisional unchained block and retries on decline.
        const cold=compiler.compile(pc,bytes,Math.min(32,limit),pages,{
          coldTrial:true, coldProbe:false, coldReadOnly:false,
          multiblock:false, tailChaining:config.coldSB===3, hoistFastMem:config.coldSB===3,
          inlineTlb:false, mem32Table32:true,
        });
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
              if (phase==='record') {
                const mask=compiler.coldMask();
                if (mask) ++proof.maskEligible;
                portable.remember(pc,bytes,coldLimit,pages,cold.coldIR,guestLen,mask);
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
          const size=copyResult(mem,output,capacity,countPtr,cold,
            census ? {source:cold.coldDeclined?'sb3-decline':'sb3-other',
              pc,bytes,limit:Math.min(32,limit),pages,page2:null} : null);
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
    requestedPage=0n;
    const mem=memory();
    if (!mem) return 0;
    const pc=asPC(pcArg), p2Base=asPC(p2BaseArg), size=u32(p2Len);
    const bytes=new Uint8Array(mem.buffer,u32(p1Ptr),u32(p1Len)).slice();
    const limit=Math.min(64,Number(maxInstructions));
    if (!Number.isSafeInteger(limit) || limit<1) throw Error('Invalid H3 instruction limit');
    const want=(u32(flags)&0x01000000)!==0;
    let staged=false, page2=null;
    try {
      if (want && p2Base!==0n && size>0) {
        if (size>4096 || (p2Base&4095n)!==0n) return 0;
        const branchBytes=new Uint8Array(mem.buffer,u32(p2Ptr),size).slice();
        compiler.stageBranchPage(p2Base,branchBytes);
        if (census) page2={base:p2Base,bytes:branchBytes};
        staged=true;
      } else compiler.clearBranchPage();
      // This is the native Node two-page bridge, including its staging cleanup.
      return jit(mem,pc,bytes,limit,countPtr,output,capacity,want && staged,page2,'branch-page');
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
    return {mode, config, calls:m.coldCalls+m.jitCalls, preRA, stats, linked:null, coldMemo,
      portable:portable ? {...portable.snapshot(),...proof} : null,
      cold:enabled ? {compileCalls:m.coldCalls, attempts:m.attempts, hits:m.staged,
        fallbacks:m.fallbacks, declined:m.declined, gateRejected:m.gateRejected,
        stageRejected:m.stageRejected, tooLarge:m.tooLarge, directBlocks:m.directBlocks, needPage:m.needPage,
        needBranchPage:m.needBranchPage, stagedBytes:m.stagedBytes} : null,
      h3:{...m}, ...(census ? {jitCensus:census.snapshot()} : {})};
  }
  globalThis.readH3Stats=snapshot;
  return {
    imports:{
      ...base,
      mode0_enabled() {
        const e=kernel();
        if (enabled && !checked) throw Error('H3 kernel not checked');
        if (enabled && !controlsReady) {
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
        if (portable) {
          portable.clear();
          proof.released=true;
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
        if (census) {
          census.close();
          if (globalThis.markH3JitCensus===census.advance) delete globalThis.markH3JitCensus;
        }
        final=snapshot();
        globalThis.readH3Stats=() => final;
      }
    },
    snapshot,
  };
}
