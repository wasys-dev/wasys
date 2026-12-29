// SPDX-License-Identifier: MIT
// Browser-only experiment. Use the identical compiler and CPU for both arms.
export async function runtimePair(profile) {
  const requestedProfile = profile;
  const lease=/^retain(8192|16384)-/.exec(profile);
  globalThis.h3InstanceLimit=lease ? Number(lease[1]) : undefined;
  if (lease) profile=profile.slice(lease[0].length);
  globalThis.h3Joint=profile.startsWith('joint-');
  if (globalThis.h3Joint) profile=profile.slice(6);
  globalThis.h3Protect=profile.startsWith('protect-');
  if (globalThis.h3Protect) profile=profile.slice(8);
  globalThis.h3Room=profile.startsWith('room-');
  if (globalThis.h3Room) profile=profile.slice(5);
  globalThis.h3InheritHot = profile.startsWith('hot-');
  if (globalThis.h3InheritHot) profile=profile.slice(4);
  globalThis.h3Plain = profile.startsWith('exact-');
  if (globalThis.h3Plain) profile=profile.slice(6);
  globalThis.h3FrameBinding=profile.startsWith('frame-') || profile.startsWith('shared-');
  globalThis.h3Share=profile.startsWith('shared-');
  if (globalThis.h3FrameBinding) profile=profile.slice(profile.indexOf('-')+1);
  globalThis.h3ContentSets = profile.startsWith('sets-');
  if (globalThis.h3ContentSets) profile=profile.slice(5);
  globalThis.h3Rolling = profile.startsWith('rolling-');
  if (globalThis.h3Rolling) profile=profile.slice(8);
  globalThis.h3Prefix = profile.startsWith('prefix-');
  const combined = /^(prefix|record)-(proof|16|32|64|128|256)$/.exec(profile);
  if (combined) profile='decline-'+combined[2];
  const heat = /^decline-(16|32|64|128|256)$/.exec(profile);
  if (heat) profile='decline-replay';
  globalThis.h3ColdGlobal = profile === 'decline-proof' ? 'verify' : profile==='decline-replay' ? 'replay' : null;
  if (globalThis.h3ColdGlobal) profile=globalThis.h3ColdGlobal==='verify' ? 'pages-proof' : 'pages-replay';
  globalThis.h3WarmRecord = combined ? (combined[2]==='proof' ? 'verify' : 'replay') : profile==='warm-proof' ? 'verify' : profile==='warm-replay' ? 'replay' : null;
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
  const chainMode = xpage ? 2 : 0;
  globalThis.h3CirMemo = profile === 'h3-exact';
  globalThis.h3PcMode = profile==='h3-global-proof' || profile==='xpage256-JITproof' ? 'verify' :
    profile==='h3-global-replay' || profile==='xpage256-JITreplay' ? 'replay' : null;
  globalThis.h3Replay = profile === 'h3-replay' || profile==='h3-body-replay' ||
    profile==='xpage256-CIR-replay' || globalThis.h3PcMode==='replay';
  globalThis.h3BodyProof = profile === 'h3-body-proof' || profile==='h3-body-replay' ||
    profile==='xpage256-CIR-replay' || !!globalThis.h3PcMode;
  globalThis.h3Portable = profile === 'h3-proof' || globalThis.h3Replay || globalThis.h3BodyProof;
  const experiment = /^h3-sb([23])-t(16|32|64|128|256)$/.exec(trace ? 'h3-sb2-t64' :
    xpage ? 'h3-sb3-t256' : globalThis.h3CirMemo || globalThis.h3Portable ? 'h3-sb3-t64' : profile);
  if (!stock && profile !== 'h3-base' && profile !== 'x86-exp' && !experiment) throw Error('Unknown execution profile');
  const mode = experiment ? 'hybrid' : 'jit';
  globalThis.h3Config = experiment ?
    Object.freeze({ coldSB: Number(experiment[1]), threshold: Number(heat?.[1] ?? experiment[2]), ac: 0, chainMode }) : null;
  async function load(file) {
    const response = await fetch('/' + file + '.wasm');
    if (!response.ok) throw Error('Missing ' + file);
    return WebAssembly.compile(await response.arrayBuffer());
  }
  const [{ createKernel }, kernel, compiler] = await Promise.all([
    import('/off/@wasys-dev/unkernel/dist/web.mjs'),
    load(stock ? 'upstream32' : 'h3-kernel'),
    stock ? null : load('h3-compiler'),
  ]);
  if (WebAssembly.Module.imports(kernel).some(e => e.module === 'wafex') === stock)
    throw Error('Unexpected CPU backend');
  const options = {
    cpus: 1, jit: true, cmdline: 'console=hvc0 rdinit=/init',
    ...(stock ? { kernel } : { wafexRuntime: { kernel, compiler, mode } }),
  };
  const samples = [];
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
      const [chain, chainHits, chainHintHits, crossPageHits] = Array.from(new BigUint64Array(
        memory.buffer, Number(e.kwfex_abi10_cir_chain_stats()), 4), Number);
      if (chain!==chainMode || (chainMode===0 && chainHits!==0) ||
          (chainMode<2 && (chainHintHits!==0 || crossPageHits!==0)))
        throw Error('Unexpected CIR chain mode');
      const f = e.kwfex_abi10_flush_diag ? read(e.kwfex_abi10_flush_diag) : [];
      return {
        chainHits, chainHintHits, crossPageHits,
        activeSlots:b[6], installed:b[7], released:b[8], hits:b[12], misses:b[13], compiles:b[14],
        resident:b[15], evictions:b[16], invalidations:b[18], retired:b[19], multiblock:b[22],
        directMode:b[23], dispatches:b[25], tailHits:b[26], resolves:b[27], resolved:b[28],
        flushAll:f[0], rebind:f[6], pollOverflows:f[23],
        asSwitch:f[10], allEvents:f[11], kernelWrites:f[14], signalRedirect:f[16],
        pfnOverflow:f[18], writeOverflow:f[19],
        nr:Array.from(new BigUint64Array(memory.buffer, Number(e.kwfex_abi10_flush_nr_diag()),51).slice(17,34),Number),
      };
    };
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
    samples.push({ stage, backend, calls, preRA, stats, cold, coldMemo, bridge:h3, portable,
      pc:globalThis.readPcModules?.(), jitProof:globalThis.readH3Stats().jitProof });
    if (globalThis.h3ColdGlobal) {
      const snap = globalThis.readH3Stats();
      Object.assign(samples.at(-1), {fallback:snap.coldGlobal, reasons:snap.reasons, early:snap.early, warm:snap.warmRecord});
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
        if (!last.enabled || last.invalid || last.instances+last.reused!==vm.slotStats.installed ||
            last.instances+last.reused!==last.hits+last.compiles+(last.plainExact?.installedHits??0)) throw Error('Invalid production host counts '+JSON.stringify(last));
        if (globalThis.h3Plain && (!last.plainExact || last.plainExact.entries || last.plainExact.held ||
            last.plainExact.installedHits!==last.plainExact.hits ||
            last.plainExact.installedHits+last.plainExact.misses!==last.plain))
          throw Error('Invalid exact module counts '+JSON.stringify(last));
        if (globalThis.h3InstanceLimit) {
          const policy=last.residentPolicy;
          if (policy?.limit!==globalThis.h3InstanceLimit || !policy.hits ||
              policy.hot || policy.idleCold || last.plainExact?.active || last.plainExact?.retained ||
              samples.some(s=>s.pc.retained>policy.limit))
            throw Error('Unexpected resident balance '+JSON.stringify(last));
        }
        if (globalThis.h3Joint) for (const sample of samples) {
          const {jitProof:j,fallback:c}=sample;
          if (j.maxBytes+c.maxBytes!==64*1024*1024 || j.maxEntries+c.maxEntries!==16384 ||
              j.entries+c.entries>16384 || j.bytes+c.bytes>64*1024*1024)
            throw Error('Joint translation budget exceeded');
        }
        if (globalThis.h3InheritHot && (!memo.inheritedMoved ||
            memo.inheritedMoved>memo.inherited || memo.inherited>memo.hits))
          throw Error('No authenticated hot code inheritance '+JSON.stringify(memo));
        if (last.retained || (globalThis.h3Share ? !last.movedReuse : last.reused))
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
            !after.different || samples[1].portable.hits!==0 ||
            samples[1].portable.recorded+(rolling?.cirWrites??0)!==after.recorded ||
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
      if (chainMode===2) {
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
    return { profile:requestedProfile, samples, stock, h3:true };
  }
  return { createKernel, options, sample, finish, bind };
}
