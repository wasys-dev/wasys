// SPDX-License-Identifier: MIT
// Browser-only experiment. Use the identical compiler and CPU for both arms.
export async function runtimePair(profile) {
  const trace = false;
  globalThis.h3Diagnostic = null;
  const stock = profile === 'upstream';
  const experiment = /^h3-(sb3|chain|xpage|xpage-replay)-t256$/.exec(profile);
  if (!stock && !experiment) throw Error('Unknown W536 execution profile');
  const chainMode = experiment?.[1] === 'chain' ? 1 :
    (experiment?.[1] === 'xpage' || experiment?.[1] === 'xpage-replay') ? 2 : 0;
  globalThis.h3CirMemo = false;
  globalThis.h3Chaining = chainMode;
  globalThis.h3Replay = experiment?.[1] === 'xpage-replay';
  globalThis.h3Portable = globalThis.h3Replay;
  const mode = experiment ? 'hybrid' : 'jit';
  globalThis.h3Config = experiment ?
    Object.freeze({ coldSB: 3, threshold: 256, ac: 0 }) : null;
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
      const [enabled, chainHits, chainHintHits, crossPageHits]=Array.from(new BigUint64Array(memory.buffer,
        Number(e.kwfex_abi10_cir_chain_stats()),4),Number);
      if (enabled!==chainMode || (chainMode===0 && chainHits!==0) ||
          (chainMode<2 && (chainHintHits!==0 || crossPageHits!==0)))
        throw Error('Cold IR chaining did not match the requested arm');
      const f = e.kwfex_abi10_flush_diag ? read(e.kwfex_abi10_flush_diag) : [];
      return {
        chainHits, chainHintHits, crossPageHits,
        activeSlots:b[6], installed:b[7], released:b[8], hits:b[12], misses:b[13], compiles:b[14],
        resident:b[15], evictions:b[16], invalidations:b[18], retired:b[19], multiblock:b[22],
        directMode:b[23], dispatches:b[25], tailHits:b[26], resolves:b[27], resolved:b[28],
        flushAll:f[0], rebind:f[6], pollOverflows:f[23],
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
    samples.push({ stage, backend, calls, preRA, stats, cold, coldMemo, bridge:h3, portable });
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
      if (globalThis.h3Portable) {
        const after=globalThis.readH3Stats().portable;
        if (!after.released || after.entries || after.bytes || after.mismatched ||
            after.replayRejected || (globalThis.h3Replay ? after.replayed : after.verified)!==after.hits ||
            !after.different || samples[1].portable.hits!==0 ||
            samples[1].portable.recorded!==after.recorded ||
            samples[2].portable.different===0 ||
            samples[3].portable.different<=samples[2].portable.different)
          throw Error('Invalid CIR differential or cleanup '+JSON.stringify(after));
      }
      if (globalThis.h3CirMemo) {
        const after = globalThis.readH3Stats().coldMemo;
        if (!after.released || after.entries || after.storageBytes || !after.staged ||
            after.invalidCandidates || after.hits !== after.staged+after.stageRejected)
          throw Error('Invalid exact CIR reuse or cleanup '+JSON.stringify(after));
      }
      // Counters must advance during the real Python launches, not just shell startup.
      if (chainMode) {
        for (let i=1; i<=3; ++i) {
          const prev=samples[i-1].backend, now=samples[i].backend;
          if (!(now.chainHits>prev.chainHits) ||
              (chainMode===2 && (!(now.chainHintHits>prev.chainHintHits) ||
                                 !(now.crossPageHits>prev.crossPageHits))))
            throw Error('No fresh W536 chaining evidence for '+samples[i].stage+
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
    return { profile, samples, stock, h3:true };
  }
  return { createKernel, options, sample, finish, bind };
}
