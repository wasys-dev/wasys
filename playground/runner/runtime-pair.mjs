// SPDX-License-Identifier: MIT
// CI-only. Select verified local artifacts, never a user-supplied module.
import { createDemandBranchPolicy, limitColdRestaging } from './demand-translation.mjs';
import { readZ2, diffZ2 } from './extract-z2.mjs';
export async function runtimePair(profile) {
  const stock = profile === 'upstream';
  globalThis.frontendJitOnly = !stock;
  globalThis.useInstallReuse = profile === 'install';
  globalThis.linkedExperiment = profile === 'linked' || profile === 'linked-base' || globalThis.useInstallReuse;
  globalThis.useLinkedBlockReuse = profile === 'linked';
  globalThis.frontendPublicPythonImage = true;
  globalThis.useFrontendReuse = ['reuse','verify','seed'].includes(profile);
  globalThis.verifyFrontendReuse = profile === 'verify';
  const pre = profile === 'pre' || profile === 'combined';
  if (profile === 'combined' || profile === 'demand') globalThis.branchPolicy = createDemandBranchPolicy();
  if (profile === 'combined') globalThis.makePolicy = limitColdRestaging;
  const mode = pre || profile === 'post' ? 'hybrid' : 'jit';
  const sdk = pre ? 'session' : 'off';
  const module = async (file) => {
    const response = await fetch('/' + file + '.wasm');
    if (!response.ok) throw Error('Missing ' + file);
    return WebAssembly.compile(await response.arrayBuffer());
  };
  const [{ createKernel }, kernel, compiler] = await Promise.all([
    import('/' + sdk + '/@wasys-dev/unkernel/dist/web.mjs'),
    module(stock ? 'upstream32' : 'drain'),
    stock ? null : module(globalThis.linkedExperiment ? 'linked-compiler' : 'reuse-compiler'),
  ]);
  if (WebAssembly.Module.imports(kernel).some((e) => e.module === 'wafex') === stock)
    throw Error('Unexpected CPU backend');
  const options = {
    cpus: 1, jit: true, cmdline: 'console=hvc0 rdinit=/init',
    ...(stock ? { kernel } : { wafexRuntime: { kernel, compiler, mode } }),
  };
  const samples = [];
  let readStats, readInvalidations, initial;
  function bind(kernel, memory) {
    readInvalidations = (stage) => {
      const e = kernel.exports;
      if (stage === 'shell') {
        if (e.kwfex_abi10_z2_optin_set(4) !== 4 ||
            e.kwfex_abi10_evict_diag_set_enabled(1) !== 1)
          throw Error('Could not activate wildcard revalidation');
        initial = readZ2(kernel, memory);
      }
      if (e.kwfex_abi10_z2_optin_get() !== 4) throw Error('Changed wildcard mode');
      return diffZ2(initial, readZ2(kernel, memory));
    };
    readStats = () => {
      const e = kernel.exports;
      const read = (fn) => fn ? Array.from(new BigUint64Array(memory.buffer, Number(fn()), 32), Number) : [];
      const f = read(e.kwfex_abi10_flush_diag), b = read(e.kwfex_abi10_backend_stats);
      const nr = Array.from(new BigUint64Array(memory.buffer, Number(e.kwfex_abi10_flush_nr_diag()),51),Number).slice(17,34);
      return { nr, pollOverflows:f[23], pollBatch:f[24], totalEvents:f[25], writeEvents:f[27],
        flushAll: f[0], byRange: f[1], byPhys: f[2], totalInvalidations: f[4], stale: f[5],
        rebind: f[6], asSwitch: f[10], flushAllCalls: f[11], kernelWrite: f[14], signals: f[16],
        dataFlush: f[17], unbind: f[28], mismatches: f[30], rejects: f[31], hits: b[12], misses: b[13],
        active: b[15], evictions: b[16], direct: b[26], resolves: b[27], resolved: b[28] };
    };
  }
  function sample(vm, stage, memo) {
    if (profile === 'record' && stage !== ['shell','python0','python1','python2','exit'][samples.length])
      throw Error('Unexpected record sample: ' + stage);
    if (stock) {
      const { compiled, failed, enabled } = vm.stats().jit;
      samples.push({ stage, compiled, failed, enabled });
    } else {
      const { calls, preRA, cold, stats, linked } = vm.executionStats;
      samples.push({
        wildcard: stage === 'exit' ? undefined : readInvalidations(stage),
        backend: stage === 'exit' ? undefined : readStats(),
        evictions: stats.evictions, staged: stats.draftStaged, authRejects: stats.authRejects,
        stage, jitCalls: calls, decodes: preRA?.totalFrontendDecodes, ra: preRA?.totalRARuns,
        frontend:globalThis.linkedExperiment ? undefined : globalThis.readFrontendReuse(), memo, emitted: memo.emitted,
        irCalls: cold?.compileCalls ?? 0, insns: stats.insnsExecuted, promotions: stats.promotedEntries,
        moduleReuse: globalThis.useInstallReuse ? globalThis.readInstallReuse() : undefined,
        linkedBlock: profile === 'linked' ? globalThis.readLinkedBlockStats() : undefined,
        linkedHits: linked?.hits ?? 0, preRA: preRA?.mode, reuse: preRA?.reuseHits,
      });
      // Sample messages and subsequent shell input use the same Worker port.
      // All replay hits after this point must originate before Python #2.
      if (profile === 'seed' && stage === 'python0') globalThis.freezeFrontendWrites();
      if (profile === 'record') {
        const f = samples.at(-1).frontend;
        if (stage === 'shell') {
          if (f.configured || f.lookups || f.hits || f.recorded)
            throw Error('Frontend active before the shell boundary');
          globalThis.startFrontendRecording();
        } else if (stage === 'python0') {
          if (!f.configured || !f.inv_ok || !f.recorded || !f.decodes ||
              f.lookups || f.hits || f.diffPC || f.samePC)
            throw Error('Record-only phase failed: ' + JSON.stringify(f));
          globalThis.freezeFrontendWrites();
        } else {
          const first = samples[1].frontend;
          if (!f.configured || !f.inv_ok || f.recorded !== first.recorded ||
              f.p2_recorded !== first.p2_recorded || f.record_rejects !== first.record_rejects ||
              f.hits !== f.diffPC + f.samePC || f.lookups !== f.hits + f.misses)
            throw Error('Frozen frontend evidence changed: ' + JSON.stringify(f));
        }
      }
    }
  }
  async function finish(vm, memo) {
    sample(vm, 'exit', memo);
    if (stock) {
      const last = samples.at(-1);
      if ((await vm.stop()).code || !last.enabled || !(last.compiled > 0) || last.failed !== 0)
        throw Error('Upstream execution failed');
    } else {
      await vm.close();
      if (globalThis.linkedExperiment) {
        const cache=globalThis.readLinkedBlockStats();
        if (profile === 'linked' ? (!cache || !cache.hits || cache.entries !== 0 || cache.bytes !== 0)
                                 : cache !== null)
          throw Error('Invalid linked cache after close: '+JSON.stringify(cache));
      }
      if (globalThis.useInstallReuse) {
        const m=globalThis.readInstallReuse();
        if (!m.enabled || !m.closed || m.entries || m.bytes || m.publishFailures || m.lookupFailures ||
            m.constructFailures || m.lookups !== m.hits + m.misses || m.constructs !== m.misses ||
            m.instances !== m.installs || m.installs !== vm.slotStats.installed ||
            m.hits + m.constructs !== m.instances || !m.admissions)
          throw Error('Invalid module evidence: '+JSON.stringify(m));
      }
      const exec = vm.executionStats;
      const s = exec.stats;
      if (exec.mode !== 'jit' || !(exec.calls > 0) || (exec.preRA && exec.preRA.mode !== 0) ||
          s.rollbackFailed !== 0 || s.registerWhileBusyViolations !== 0 || s.fixtureCirExports !== 0 ||
          (mode === 'hybrid' ? !(s.insnsExecuted > 0 && s.realFexCirExports > 0 && s.promotedEntries > 0)
            : s.insnsExecuted !== 0))
        throw Error('Invalid execution evidence: ' + JSON.stringify(samples));
      if (samples.length !== 5)
        throw Error('Premature Linux exit: ' + JSON.stringify(samples.at(-1)));
      if (!globalThis.linkedExperiment) {
        const f = samples[3].frontend;
        if (globalThis.useFrontendReuse ?
            (!f.configured || !f.lookups || !f.hits || !f.inv_ok || f.verify_mismatch ||
             f.diffPC + f.samePC !== f.hits ||
             (globalThis.verifyFrontendReuse && !f.verify_exact)) :
            (f.configured || f.hits || f.lookups))
          throw Error('Invalid frontend evidence: ' + JSON.stringify(f));
        if (profile === 'record') {
          const first = samples[1].frontend;
          if (!first.recorded || f.recorded !== first.recorded || f.diffPC <= first.diffPC ||
              samples[4].frontend.recorded !== first.recorded)
            throw Error('No different-PC reuse from the frozen recording: ' + JSON.stringify([first,f]));
        }
        if (profile === 'seed') {
          const first = samples[1].frontend;
          if (!first.recorded || first.recorded !== f.recorded || f.diffPC <= first.diffPC)
            throw Error('No different-PC reuse from the frozen seed: ' + JSON.stringify([first,f]));
        }
      }
    }
    const branch = globalThis.branchPolicy?.snapshot();
    const drafts = globalThis.restaging && globalThis.restaging.snapshot();
    if (globalThis.makePolicy && !drafts?.bypass) throw Error('Inactive restaging policy');
    if (globalThis.branchPolicy && !branch.first) throw Error('Inactive branch policy');
    if (globalThis.restaging) globalThis.restaging.clear();
    return { profile, samples, stock, branch, drafts };
  }
  return { createKernel, options, sample, finish, bind };
}
