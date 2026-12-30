// SPDX-License-Identifier: MIT
// Browser-only experiment. Compare revalidation policies in the same Linux CPU image.
export async function runtimePair(profile) {
  const requestedProfile = profile;
  const variant='pfn-batch-edge-online-joint-defer-hot-exact-shared-sets-rolling-prefix-32';
  globalThis.h3WarmFunnel=profile.startsWith('funnel-');
  if (globalThis.h3WarmFunnel) profile=profile.slice(7);
  const warmControl=profile.startsWith('warm-control-');
  if (warmControl) profile=profile.slice(13);
  globalThis.h3WarmTargets=profile.startsWith('warm-targets-');
  if (warmControl && globalThis.h3WarmTargets) throw Error('Mixed warm profiles');
  globalThis.h3WarmAccounting=warmControl || globalThis.h3WarmTargets;
  if (globalThis.h3WarmFunnel && !globalThis.h3WarmAccounting)
    throw Error('Warm funnel requires a warm accounting profile');
  if (globalThis.h3WarmTargets) profile=profile.slice(13);
  const alternative=profile.startsWith('alt-');
  if (alternative) profile=profile.slice(4);
  globalThis.h3AlignedOrigin=profile.startsWith('aligned-');
  if (globalThis.h3AlignedOrigin) profile=profile.slice(8);
  const fixedProfile=profile.startsWith('stage-fixed-');
  if (globalThis.h3AlignedOrigin && fixedProfile) throw Error('Mixed region binding profiles');
  globalThis.h3StageFixedEntries=globalThis.h3AlignedOrigin || fixedProfile;
  if (fixedProfile) profile=profile.slice(12);
  globalThis.h3RegionCoverage=profile.startsWith('coverage-');
  if (globalThis.h3RegionCoverage) profile=profile.slice(9);
  globalThis.h3CompilerAB=profile===variant;
  if (globalThis.h3WarmAccounting && (!alternative || !globalThis.h3AlignedOrigin || !globalThis.h3CompilerAB))
    throw Error('Warm targets require the aligned AP compiler profile');
  if (globalThis.h3RegionCoverage && (!alternative || !globalThis.h3CompilerAB))
    throw Error('Invalid region coverage profile');
  if (globalThis.h3StageFixedEntries && (!alternative || !globalThis.h3CompilerAB || globalThis.h3RegionCoverage))
    throw Error('Invalid fixed entry staging profile');
  if (alternative && !globalThis.h3CompilerAB) throw Error('Invalid alternate compiler profile');
  globalThis.h3FramePfn=profile.startsWith('pfn-');
  if (globalThis.h3FramePfn) profile=profile.slice(4);
  globalThis.h3Batch=profile.startsWith('batch-');
  if (globalThis.h3Batch) profile=profile.slice(6);
  globalThis.h3Boundary=profile.startsWith('edge-');
  if (globalThis.h3Boundary) profile=profile.slice(5);
  globalThis.h3Fixed=profile.startsWith('fixed-');
  if (globalThis.h3Fixed) profile=profile.slice(6);
  globalThis.h3Online=profile.startsWith('online-');
  if (globalThis.h3Online) profile=profile.slice(7);
  globalThis.h3FirstUse=profile.startsWith('first-');
  if (globalThis.h3FirstUse) profile=profile.slice(6);
  globalThis.h3Dynamic = profile.startsWith('dyn-');
  if (globalThis.h3Dynamic) profile=profile.slice(4);
  globalThis.h3Lease=profile.startsWith('lease-');
  if (globalThis.h3Lease) profile=profile.slice(6);
  globalThis.h3Joint=profile.startsWith('joint-');
  if (globalThis.h3Joint) profile=profile.slice(6);
  const deferred=profile.startsWith('defer-');
  if (deferred) profile=profile.slice(6);
  globalThis.h3InheritHot = profile.startsWith('hot-');
  if (globalThis.h3InheritHot) profile=profile.slice(4);
  globalThis.h3Plain = profile.startsWith('exact-');
  if (globalThis.h3Plain) profile=profile.slice(6);
  globalThis.h3FrameBinding=profile.startsWith('frame-') || profile.startsWith('shared-');
  globalThis.h3Share=profile.startsWith('shared-');
  globalThis.h3FrameInstanceLimit=globalThis.h3Share ? 16384 : 8192;
  if (globalThis.h3FrameBinding) profile=profile.slice(profile.indexOf('-')+1);
  if (globalThis.h3AlignedOrigin) {
    if (!globalThis.h3FrameBinding || !globalThis.h3Share || globalThis.h3Fixed)
      throw Error('Aligned origin requires shared frame binding');
    // Plain modules still require exact bytes. Only the dedicated ap host
    // may retain an aligned instance under its separate binding checks.
    // The bridge independently checks the source, offset and execute grant.
    if (!globalThis.h3Plain || globalThis.h3Lease)
      throw Error('Aligned exact module comparison requires no plain instance leasing');
  }
  globalThis.h3ContentSets = profile.startsWith('sets-');
  if (globalThis.h3ContentSets) profile=profile.slice(5);
  globalThis.h3Rolling = profile.startsWith('rolling-');
  if (globalThis.h3Rolling) profile=profile.slice(8);
  globalThis.h3Prefix = profile.startsWith('prefix-');
  const combined = /^(prefix|record)-(proof|16|32|64|128|256|512|1024)$/.exec(profile);
  if (combined) profile='decline-'+combined[2];
  const heat = /^decline-(16|32|64|128|256|512|1024)$/.exec(profile);
  if (heat) profile='decline-replay';
  globalThis.h3ColdGlobal = profile === 'decline-proof' ? 'verify' : profile==='decline-replay' ? 'replay' : null;
  if (globalThis.h3ColdGlobal) profile=globalThis.h3ColdGlobal==='verify' ? 'pages-proof' : 'pages-replay';
  globalThis.h3WarmRecord = globalThis.h3Online ? null : combined ? (combined[2]==='proof' ? 'verify' : 'replay') : profile==='warm-proof' ? 'verify' : profile==='warm-replay' ? 'replay' : null;
  if (globalThis.h3WarmRecord && !combined) profile='pages-replay';
  globalThis.pageWindows = profile==='pages-proof' || profile==='pages-replay';
  if (globalThis.pageWindows) profile=profile==='pages-proof' ? 'rel32-proof' : 'rel32-replay';
  globalThis.h3WritePolicy = profile==='wide-w1' ? 1 : profile==='wide-w3' ? 3 : 0;
  globalThis.h3MaxMiB = profile==='wide-large' ? 96 : 32;
  if (globalThis.h3WritePolicy || profile==='wide-large') profile='rel32-replay';
  globalThis.h3Rel32 = profile === 'rel32-proof' || profile === 'rel32-replay';
  if (globalThis.h3Rel32) profile = profile === 'rel32-proof' ? 'xpage256-JITproof' : 'xpage256-JITreplay';
  const trace = profile.startsWith('diag-');
  globalThis.h3Diagnostic = trace ? profile : null;
  const stock = profile === 'upstream';
  const xpage = ['xpage256','xpage256-CIR-replay','xpage256-JITproof','xpage256-JITreplay'].includes(profile);
  const chainMode = xpage ? (deferred ? 3 : 2) : 0;
  globalThis.h3CirMemo = profile === 'h3-exact';
  globalThis.h3PcMode = profile==='h3-global-proof' || profile==='xpage256-JITproof' ? 'verify' :
    profile==='h3-global-replay' || profile==='xpage256-JITreplay' ? 'replay' : null;
  globalThis.h3Replay = profile === 'h3-replay' || profile==='h3-body-replay' ||
    profile==='xpage256-CIR-replay' || globalThis.h3PcMode==='replay';
  globalThis.h3BodyProof = profile === 'h3-body-proof' || profile==='h3-body-replay' ||
    profile==='xpage256-CIR-replay' || !!globalThis.h3PcMode;
  globalThis.h3Portable = profile === 'h3-proof' || globalThis.h3Replay || globalThis.h3BodyProof;
  const experiment = /^h3-sb([23])-t(16|32|64|128|256|512|1024)$/.exec(trace ? 'h3-sb2-t64' :
    xpage ? 'h3-sb3-t256' : globalThis.h3CirMemo || globalThis.h3Portable ? 'h3-sb3-t64' : profile);
  if (!stock && profile !== 'h3-base' && profile !== 'x86-exp' && !experiment) throw Error('Unknown execution profile');
  const mode = experiment ? 'hybrid' : 'jit';
  globalThis.h3Config = experiment ?
    Object.freeze({ coldSB: Number(experiment[1]), threshold: combined?.[2]==='proof' ? 64 : Number(heat?.[1] ?? experiment[2]), ac: 0, chainMode }) : null;
  const variantName=alternative ? 'candidate' : 'original';
  let compilerSha=null;
  const pins=stock ? null : await (async () => {
    const response=await fetch('/h3-compiler-pins.json');
    if (!response.ok) throw Error('Missing H3 compiler pins');
    const value=await response.json();
    if (!/^[0-9a-f]{64}$/.test(value.original) || !/^[0-9a-f]{64}$/.test(value.candidate) ||
        value.original===value.candidate) throw Error('Invalid H3 compiler pins');
    return value;
  })();
  async function load(file, expectedSha) {
    const response = await fetch('/' + file + '.wasm');
    if (!response.ok) throw Error('Missing ' + file);
    const bytes=await response.arrayBuffer();
    if (expectedSha) {
      const hash=await crypto.subtle.digest('SHA-256', bytes);
      const actual=Array.from(new Uint8Array(hash), b=>b.toString(16).padStart(2,'0')).join('');
      if (actual!==expectedSha) throw Error('H3 compiler SHA-256 mismatch: '+file);
      compilerSha=actual;
    }
    return WebAssembly.compile(bytes);
  }
  const [{ createKernel }, kernel, compiler] = await Promise.all([
    import('/off/@wasys-dev/unkernel/dist/web.mjs'),
    load(stock ? 'upstream32' : 'h3-kernel'),
    stock ? null : load(alternative ? 'h3-candidate-compiler' : 'h3-compiler', pins[variantName]),
  ]);
  if (!stock && compilerSha!==pins[variantName]) throw Error('Missing verified H3 compiler');
  if (WebAssembly.Module.imports(kernel).some(e => e.module === 'wafex') === stock)
    throw Error('Unexpected CPU backend');
  const options = {
    cpus: 1, jit: true, cmdline: 'console=hvc0 rdinit=/init',
    ...(stock ? { kernel } : { wafexRuntime: { kernel, compiler, mode } }),
  };
  const samples = [];
  const warmFields=['queries','offered','consumed','covered','regions','retried','grown','published'];
  function readWarm(stats,previous) {
    const value=stats?.warmTargets;
    if (!value || warmFields.some(k=>!Number.isSafeInteger(value[k]) || value[k]<0 ||
        (previous && value[k]<previous[k])))
      throw Error('Invalid warm target counters '+JSON.stringify({value,previous}));
    return Object.fromEntries(warmFields.map(k=>[k,value[k]]));
  }
  function fixedSnapshot(bridge,previous) {
    if (!bridge) throw Error('Missing fixed entry evidence');
    const value={...bridge,...(bridge.warm ? {warm:{...bridge.warm}} : {})};
    const fields=['regions','attempted','staged','rejected','installed','hints','reused'];
    if (fields.some(k=>!Number.isSafeInteger(value[k]) || value[k]<0 ||
        (previous && value[k]<previous[k])) || value.attempted!==value.staged+value.rejected ||
        value.installed>value.staged || value.reused>value.hints ||
        (previous && value.hints-value.reused<previous.hints-previous.reused))
      throw Error('Invalid fixed entry counters '+JSON.stringify({value,previous}));
    if (globalThis.h3WarmAccounting) {
      const w=value.warm, before=previous?.warm;
      const keys=['offered','certified','reused','regions','queries'];
      if (!w || keys.some(k=>!Number.isSafeInteger(w[k]) || w[k]<0 || (before && w[k]<before[k])) ||
          w.certified>w.offered || w.regions>w.certified || w.regions>value.installed ||
          w.certified>value.staged || w.reused>value.reused || (w.reused && !w.certified))
        throw Error('Invalid warm admission counters '+JSON.stringify({w,value,previous}));
    } else if (value.warm != null) throw Error('Unexpected warm admission counters');
    return value;
  }
  function checkWarmAdmission(f,targets) {
    if (!globalThis.h3WarmAccounting) return;
    const w=f?.warm;
    if (!w || (globalThis.h3WarmTargets ?
        (!targets || w.offered!==targets.offered || w.queries>targets.queries ||
         w.certified>targets.covered || w.regions>targets.regions) :
        Object.values(w).some(n=>n!==0)))
      throw Error('Warm admission attribution mismatch '+JSON.stringify({w,targets}));
  }
  let readBackend;
  function bind(instance, memory) {
    if (stock) return;
    readBackend = () => {
      const e = instance.exports;
      const read = (fn) => {
        const address = Number(fn());
        return Array.from(new BigUint64Array(memory.buffer, address, 32), Number);
      };
      const b = read(e.kwfex_abi10_backend_stats);
      const traceWords=new BigUint64Array(memory.buffer,Number(e.kwfex_abi10_retire_trace()),1+64*9);
      const retireCount=Number(traceWords[0]);
      const retireTrace=[];
      for (let i=Math.max(0,retireCount-64);i<retireCount;i++) {
        const start=1+9*(i%64);
        retireTrace.push(Array.from(traceWords.subarray(start,start+9),Number));
      }
      const [marked,rebound,frameRejected,...frameFunnel]=Array.from(new BigUint64Array(
        memory.buffer,Number(e.kwfex_abi10_frame_counts()),47),Number);
      const [recheckEnabled,detached,rechecked]=Array.from(new BigUint64Array(
        memory.buffer,Number(e.kwfex_abi10_batch_counts()),3),Number);
      const [chain, chainHits, chainHintHits, crossPageHits] = Array.from(new BigUint64Array(
        memory.buffer, Number(e.kwfex_abi10_cir_chain_stats()), 4), Number);
      if (chain!==chainMode || (chainMode===0 && chainHits!==0) ||
          (chainMode<2 && (chainHintHits!==0 || crossPageHits!==0)))
        throw Error('Unexpected CIR chain mode');
      const f = e.kwfex_abi10_flush_diag ? read(e.kwfex_abi10_flush_diag) : [];
      return {
        chainHits, chainHintHits, crossPageHits,
        retireCount, retireTrace, activeSlots:b[6], installed:b[7], released:b[8], hits:b[12], misses:b[13], compiles:b[14],
        marked, rebound, frameRejected, frameFunnel, recheckEnabled, detached, rechecked, resident:b[15], evictions:b[16], invalidations:b[18], retired:b[19], multiblock:b[22],
        directMode:b[23], dispatches:b[25], tailHits:b[26], resolves:b[27], resolved:b[28],
        flushAll:f[0], rebind:f[6], pollOverflows:f[23],
        asSwitch:f[10], allEvents:f[11], kernelWrites:f[14], signalRedirect:f[16],
        pfnOverflow:f[18], writeOverflow:f[19],
        nr:Array.from(new BigUint64Array(memory.buffer, Number(e.kwfex_abi10_flush_nr_diag()),51).slice(17,34),Number),
      };
    };
    // CI reads these cumulative counters only while the guest is blocked at
    // the hot-loop handshakes. No generated memory access is instrumented.
    if (globalThis.h3CompilerAB) {
      globalThis.readH3HotBackend=()=>({backend:readBackend(),stats:globalThis.readH3Stats().stats});
    }
  }
  function sample(vm, stage) {
    if (stock) {
      const { compiled, failed, enabled } = vm.stats().jit;
      samples.push({ stage, compiled, failed, enabled });
      return;
    }
    const { calls, preRA, stats, cold, coldMemo, h3, portable } = vm.executionStats;
    const backend = stage === 'exit' ? undefined : readBackend();
    if (backend && (backend.activeSlots + backend.released !== backend.installed ||
        !backend.multiblock || backend.directMode !== 3 || backend.pollOverflows !== 0))
      throw Error('Unexpected runtime configuration or slots ' + JSON.stringify(backend));
    const h3Snap=globalThis.readH3Stats(), pc=globalThis.readPcModules?.();
    const stageFixed=globalThis.h3StageFixedEntries
      ? fixedSnapshot(h3Snap.stageFixed,samples.at(-1)?.stageFixed) : undefined;
    const warmTargets=globalThis.h3WarmTargets ? readWarm(h3Snap,samples.at(-1)?.warmTargets) : undefined;
    checkWarmAdmission(stageFixed,warmTargets);
    if (!globalThis.h3WarmTargets && h3Snap.warmTargets != null)
      throw Error('Unexpected warm target counters');
    if (globalThis.h3AlignedOrigin) {
      const a=pc?.alignedFrame, prev=samples.at(-1)?.pc?.alignedFrame;
      const counters=['hits','moved','misses','offsetRejects','installedHits','installedMoved'];
      if (!a || counters.some(k=>!Number.isSafeInteger(a[k]) || a[k]<0 || (prev && a[k]<prev[k])) ||
          a.moved>a.hits || a.installedHits>a.hits || a.installedMoved>a.moved ||
          a.installedMoved>a.installedHits || (backend && pc.instances+pc.reused!==backend.installed))
        throw Error('Invalid AP host sample '+stage+' '+JSON.stringify({a,pc,backend}));
    }
    samples.push({ stage, region:h3Snap.region, backend, calls, preRA, stats, cold, coldMemo, bridge:h3, portable,
      ...(warmTargets ? {warmTargets} : {}),
      ...(globalThis.h3WarmFunnel ? {warmFunnel:h3Snap.warmFunnel} : {}),
      ...(h3Snap.regionCoverage ? {regionCoverage:h3Snap.regionCoverage} : {}),
      ...(stageFixed ? {stageFixed} : {}),
      ...(h3Snap.alignedProof ? {alignedProof:h3Snap.alignedProof} : {}),
      pc, jitProof:h3Snap.jitProof });
    if (globalThis.h3ColdGlobal) {
      const snap = globalThis.readH3Stats();
      Object.assign(samples.at(-1), {fallback:snap.coldGlobal, reasons:snap.reasons, early:snap.early, warm:snap.warmRecord});
      if (globalThis.h3Online) return;
      if (stage === 'shell') globalThis.setColdGlobalPhase('record');
      if (stage === 'python0') globalThis.setColdGlobalPhase('verify');
    }
    if (globalThis.h3Portable) {
      if (stage === 'shell') globalThis.setPortablePhase('record');
      if (stage === 'python0') globalThis.setPortablePhase('verify');
    }
  }
  async function finish(vm) {
    if (trace) console.error('H3_DIAG '+JSON.stringify(vm.executionStats));
    sample(vm, 'exit');
    if (stock) {
      const last = samples.at(-1);
      if ((await vm.stop()).code || !last.enabled || !(last.compiled > 0) || last.failed !== 0)
        throw Error('Upstream execution failed');
    } else {
      await vm.close();
      delete globalThis.readH3HotBackend;
      const exec = vm.executionStats;
      if (globalThis.h3ColdGlobal) {
        const s=globalThis.readH3Stats();
        const f=s.coldGlobal;
        if (globalThis.h3Prefix && !(samples[1].early>samples[0].early))
          throw Error('Missing prefix retries');
        console.log('COLD_MEMO_END '+JSON.stringify(f));
        if (!f.released || f.bytes || f.entries || f.capacityFallbacks || f.hits!==f.exact+f.replayed ||
            !f.moved || (globalThis.h3ColdGlobal==='verify' ? f.replayed : f.exact))
          throw Error('Unproven cold fallback reuse '+JSON.stringify(f));
        for (const i of [2,3]) {
          if (samples[i].fallback.moved<=samples[i-1].fallback.moved)
            throw Error('Missing relocated SB3 hit');
        }
      }
      if (globalThis.h3WarmRecord) {
        const w=globalThis.readH3Stats().warmRecord;
        console.log('RECORD_RESULT '+JSON.stringify(w));
        if (!w.released || !w.hits || w.mismatched || w.stageRejected ||
            w.hits!==w.verified+w.replayed ||
            (globalThis.h3WarmRecord==='verify' ? w.replayed : w.verified))
          throw Error('Record replay validation failed '+JSON.stringify(w));
      }
      if (globalThis.h3PcMode) {
        const last=globalThis.readPcModules(), memo=globalThis.readH3Stats().jitProof;
        if (globalThis.h3AlignedOrigin) {
          const a=last.alignedFrame, before=samples.at(-1).pc?.alignedFrame;
          const counters=['hits','moved','misses','offsetRejects','installedHits','installedMoved'];
          const proof=globalThis.readH3Stats().alignedProof;
          if (!a || !before || !a.installedHits || !proof?.sourceMovedReplayed ||
              proof.sourceMovedReplayed>proof.replayed || counters.some(k=>a[k]!==before[k]))
            throw Error('Missing or changed AP installation evidence '+JSON.stringify({a,before,proof}));
          // The host sees the original trailer, not the requested guest PC.
          console.log('H3_ALIGNED_HOST',JSON.stringify({mode:requestedProfile,
            host:{hits:a.hits,trailerMoved:a.moved,installedHits:a.installedHits,
              installedTrailerMoved:a.installedMoved,misses:a.misses,offsetRejects:a.offsetRejects},
            sourceMovedReplayed:proof.sourceMovedReplayed,sourceMovedVerified:proof.sourceMovedVerified,
            samples:samples.map(({stage,pc,alignedProof})=>({stage,installed:pc.instances+pc.reused,
              hostTrailerMoved:pc.alignedFrame.moved,installedHits:pc.alignedFrame.installedHits,
              sourceMovedReplayed:alignedProof.sourceMovedReplayed}))}));
        }
        if (globalThis.h3Share && (last.frameRetention?.limit!==globalThis.h3FrameInstanceLimit ||
            last.frameRetention.peak>globalThis.h3FrameInstanceLimit || last.frameRetention.retained!==0 ||
            last.frameRetention.peakModuleBytes>last.frameRetention.moduleByteLimit))
          throw Error('Frame retention bounds or cleanup failed');
        if (globalThis.h3FramePfn) {
          const p=globalThis.readH3Stats().framePfn;
          console.log('H3_FRAME_PFN',JSON.stringify({mode:requestedProfile,...p}));
          if (!p.released || p.mismatch || p.discarded || !p.delivered ||
              p.delivered!==p.fresh+p.replayed)
            throw Error('Frame receipt imbalance '+JSON.stringify(p));
        }
        if (globalThis.h3Boundary) {
          const b=globalThis.readH3Stats().boundary;
          console.log('H3_BOUNDARY',JSON.stringify({mode:requestedProfile,...b}));
          if (!b.released || !b.hits || !b.stored || b.verified+b.replayed!==b.hits ||
              (globalThis.h3PcMode==='verify' ? b.replayed : b.verified))
            throw Error('Boundary reauthorization proof missing '+JSON.stringify(b));
        }
        if (!last.enabled || last.invalid || last.instances+last.reused!==vm.slotStats.installed ||
            last.instances+last.reused!==last.hits+last.compiles+(last.plainExact?.installedHits??0)) throw Error('Invalid production host counts '+JSON.stringify(last));
        if (globalThis.h3Plain && (!last.plainExact || last.plainExact.entries || last.plainExact.held ||
            last.plainExact.installedHits!==last.plainExact.hits ||
            last.plainExact.installedHits+last.plainExact.misses!==last.plain))
          throw Error('Invalid exact module counts '+JSON.stringify(last));
        if (globalThis.h3Lease && (!last.plainExact?.stateless || last.plainExact.active ||
            last.plainExact.retained || last.plainExact.reused > last.plainExact.installedHits))
          throw Error('Unexpected lease balance '+JSON.stringify(last));
        if (globalThis.h3Joint) for (const sample of samples) {
          const {jitProof:j,fallback:c}=sample;
          if (j.maxBytes+c.maxBytes!==64*1024*1024 || j.maxEntries+c.maxEntries!==16384 ||
              j.entries+c.entries>16384 || j.bytes+c.bytes>64*1024*1024)
            throw Error('Joint translation budget exceeded');
        }
        if (globalThis.h3InheritHot && (!memo.inheritedMoved ||
            memo.inheritedMoved>memo.inherited || memo.inherited>memo.hits))
          throw Error('No authenticated hot code inheritance '+JSON.stringify(memo));
        if (last.retained || (globalThis.h3Share ?
            (globalThis.h3AlignedOrigin ? !last.reused : !last.movedReuse) : last.reused))
          throw Error('Unexpected shared entry lifetime: '+JSON.stringify(last));
        if (!last.closed || last.held || last.entries || !memo.released || memo.bytes || memo.entries ||
            !memo.moved || memo.hits!==memo.exact+memo.replayed ||
            (globalThis.h3PcMode==='verify' ? memo.replayed!==0 : memo.exact!==0))
          throw Error('Incomplete PC binding trial '+JSON.stringify({last,memo}));
        for (const i of [2,3]) {
          if (samples[i].pc.moved<=samples[i-1].pc.moved ||
              samples[i].jitProof.moved<=samples[i-1].jitProof.moved)
            throw Error('No moved code in '+samples[i].stage+' '+JSON.stringify(samples[i].jitProof));
        }
      }
      if (globalThis.h3Portable) {
        const {portable:after,rolling}=globalThis.readH3Stats();
        if (globalThis.h3Rolling) {
          console.log('H3_REFRESH',JSON.stringify({mode:requestedProfile,...rolling}));
          if (!rolling?.released || !rolling.cirWrites || !rolling.jitWrites ||
              after.freezes || after.frozenRejects)
            throw Error('Inactive or unreleased process memo '+JSON.stringify(rolling));
        }
        if (globalThis.pageWindows && (!after.pageReuses || after.pageCount || after.pageRefs ||
            after.storageBytes || after.pageStorageBytes || after.pageFilledBytes ||
            samples[1].portable.storageBytes > 32*1024*1024))
          throw Error('Invalid source window retention or disposal: '+JSON.stringify(after));
        if ((globalThis.h3Rel32 && !(after.farHits > 0 && after.farRecorded > 0)) ||
            !after.released || after.entries || after.bytes || after.mismatched ||
            after.replayRejected || (globalThis.h3Replay ? after.replayed : after.verified)!==after.hits ||
            !after.different || (globalThis.h3Online ? !samples[1].portable.hits : samples[1].portable.hits!==0) ||
            (globalThis.h3Online ? 0 : samples[1].portable.recorded)+(rolling?.cirWrites??0)!==after.recorded ||
            samples[2].portable.different===0 ||
            samples[3].portable.different<=samples[2].portable.different ||
            (globalThis.h3BodyProof && (!after.bodyDifferent || !samples[3].portable.bodyDifferent)))
          throw Error('Invalid CIR differential or cleanup '+JSON.stringify(after));
      }
      if (globalThis.h3CirMemo) {
        const after = globalThis.readH3Stats().coldMemo;
        if (!after.released || after.entries || after.storageBytes || !after.staged ||
            after.invalidCandidates || after.hits !== after.staged+after.stageRejected)
          throw Error('Invalid exact CIR reuse or cleanup '+JSON.stringify(after));
      }
      if (chainMode>=2) {
        for (const i of [1,2,3]) {
          const prev=samples[i-1].backend, now=samples[i].backend;
          if (!(now.chainHits>prev.chainHits && now.chainHintHits>prev.chainHintHits &&
                now.crossPageHits>prev.crossPageHits))
            throw Error('No fresh W536 cross-page chain evidence for '+samples[i].stage+
              ': '+JSON.stringify({prev,now}));
        }
      }
      const s = exec.stats;
      if (exec.mode !== mode || exec.preRA?.mode !== (experiment && profile !== 'diag-post' ? 1 : 0) || !exec.preRA.lowerCalls || !(exec.calls > 0) || s.rollbackFailed !== 0 ||
          s.registerWhileBusyViolations !== 0 || s.fixtureCirExports !== 0 ||
          (experiment ? !(s.insnsExecuted > 0 && s.realFexCirExports > 0 && s.promotedEntries > 0)
            : s.insnsExecuted !== 0))
        throw Error('Invalid execution evidence: ' + JSON.stringify(samples.at(-1)));
    }
    const normalJit=stock ? undefined : globalThis.readH3Stats().normalJit;
    const regionCoverage=globalThis.h3RegionCoverage ? globalThis.readH3Stats().regionCoverage : undefined;
    if (globalThis.h3RegionCoverage && (!regionCoverage || !regionCoverage.clears ||
        !regionCoverage.observations || !regionCoverage.valid || regionCoverage.invalid ||
        regionCoverage.entries || regionCoverage.storageBytes || regionCoverage.nodes || regionCoverage.indexedNodes))
      throw Error('Region coverage evidence or cleanup failed '+JSON.stringify(regionCoverage));
    const stageFixed=globalThis.h3StageFixedEntries
      ? fixedSnapshot(globalThis.readH3Stats().stageFixed,samples.at(-1)?.stageFixed) : undefined;
    if (globalThis.h3StageFixedEntries && (!stageFixed ||
        stageFixed.attempted!==stageFixed.staged+stageFixed.rejected))
      throw Error('Invalid fixed entry staging evidence '+JSON.stringify(stageFixed));
    const alignedProof=globalThis.h3AlignedOrigin ? globalThis.readH3Stats().alignedProof : undefined;
    const warmTargets=globalThis.h3WarmTargets ? readWarm(globalThis.readH3Stats(),samples.at(-1)?.warmTargets) : undefined;
    checkWarmAdmission(stageFixed,warmTargets);
    if (globalThis.h3WarmTargets && (!warmTargets.grown || !warmTargets.published ||
        warmTargets.published>warmTargets.grown || warmTargets.published>warmTargets.covered ||
        !warmTargets.queries || !warmTargets.offered ||
        !warmTargets.consumed || !warmTargets.covered || !warmTargets.regions ||
        !samples[3]?.warmTargets || !samples[0]?.warmTargets ||
        samples[3].warmTargets.consumed<=samples[0].warmTargets.consumed ||
        samples[3].warmTargets.covered<=samples[0].warmTargets.covered))
      throw Error('Ineffective warm targets: no consumed region coverage '+JSON.stringify({warmTargets,stageFixed}));
    if (globalThis.h3AlignedOrigin && (!alignedProof?.ready || !alignedProof.released ||
        alignedProof.priorRejected || !alignedProof.replayed || !alignedProof.moved ||
        alignedProof.moved!==alignedProof.sourceMovedReplayed+alignedProof.sourceMovedVerified ||
        alignedProof.sourceMovedReplayed>alignedProof.replayed ||
        alignedProof.sourceMovedVerified>alignedProof.verified ||
        !alignedProof.replayStaged || alignedProof.replayStaged>alignedProof.staged ||
        !stageFixed?.reused))
      throw Error('Missing aligned origin replay or resident entry evidence '+JSON.stringify({alignedProof,stageFixed}));
    return { profile:requestedProfile, samples, stock, h3:true, normalJit, regionCoverage, stageFixed, alignedProof,
      warmTargets,
      compiler:stock ? undefined : {variant:variantName, sha:compilerSha} };
  }
  return { createKernel, options, sample, finish, bind };
}
