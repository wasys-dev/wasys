// SPDX-License-Identifier: MIT
// CI-only. Select verified local artifacts, never a user-supplied module.
import { createDemandBranchPolicy, limitColdRestaging } from './demand-translation.mjs';
import { readZ2, diffZ2 } from './extract-z2.mjs';
const z2Masks = { z0: 0, z1: 1, z2: 2, z4: 4 };
export async function runtimePair(profile) {
  const stock = profile === 'upstream';
  const z2Mask = Object.hasOwn(z2Masks, profile) ? z2Masks[profile] : null;
  const z2Run = z2Mask !== null;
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
    module(stock ? 'upstream32' : z2Run || profile === 'drain' ? 'drain' : 'kernel32'),
    stock ? null : module('trial'),
  ]);
  if (WebAssembly.Module.imports(kernel).some((e) => e.module === 'wafex') === stock)
    throw Error('Unexpected CPU backend');
  const options = {
    cpus: 1, jit: true, cmdline: 'console=hvc0 rdinit=/init',
    ...(stock ? { kernel } : { wafexRuntime: { kernel, compiler, mode } }),
  };
  const samples = [];
  let readStats, readZ2Stats, enableDiagnostic, readPressureSlots;
  let pressure = false, pressurePc = false;
  function bind(kernel, memory) {
    // extraImports runs before instantiation. Enable only when the shell
    // sample arrives, before the first command enters this Worker.
    if (z2Run) enableDiagnostic = () => {
      const e = kernel.exports;
      if (typeof e.kwfex_abi10_z2_optin_set !== 'function' ||
          typeof e.kwfex_abi10_z2_optin_get !== 'function' ||
          typeof e.kwfex_abi10_evict_diag_set_enabled !== 'function' ||
          e.kwfex_abi10_z2_optin_set(z2Mask) !== z2Mask ||
          e.kwfex_abi10_z2_optin_get() !== z2Mask ||
          e.kwfex_abi10_evict_diag_set_enabled(1) !== 1)
        throw Error('Unable to enable Z2 profile: ' + profile);
      readZ2Stats = () => readZ2(kernel, memory);
    };
    // Live slot-manager counters, not the code-cache entry count.
    if (profile === 'z4') readPressureSlots = () => {
      const e = kernel.exports;
      if (typeof e.kwfex_slot_stats !== 'function' || typeof e.kwfex_slot_capacity !== 'function')
        throw Error('Missing Z4 slot diagnostics');
      const capacity = Number(e.kwfex_slot_capacity());
      const ptr = Number(e.kwfex_slot_stats());
      const [active, installed, released, installFailures, staleRejects, fullRejects, badArgs] =
        Array.from(new BigUint64Array(memory.buffer, ptr, 7), Number);
      return { capacity, active, installed, released, installFailures, staleRejects, fullRejects, badArgs };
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
  function sample(vm, stage) {
    // The CI worker receives only the stage name, so the first sample also
    // selects pressure mode. Normal profiles never read the slot diagnostics.
    if (stage === 'shell-pressure' || stage === 'shell-pressure-pc') {
      if (profile !== 'z4' || pressure || samples.length) throw Error('Invalid Z4 pressure start');
      pressure = true;
      pressurePc = stage === 'shell-pressure-pc';
      stage = 'shell';
    }
    if (stock) {
      const { compiled, failed, enabled } = vm.stats().jit;
      samples.push({ stage, compiled, failed, enabled });
    } else {
      const { calls, preRA, cold, stats, linked } = vm.executionStats;
      if (z2Run && stage === 'shell') enableDiagnostic();
      samples.push({
        backend: stage === 'exit' ? undefined : readStats(),
        ...(z2Run && stage !== 'exit' ? { z2: readZ2Stats() } : {}),
        ...(pressure && stage !== 'exit' ? { slots: readPressureSlots() } : {}),
        evictions: stats.evictions, staged: stats.draftStaged, authRejects: stats.authRejects,
        stage, jitCalls: calls, decodes: preRA.totalFrontendDecodes, ra: preRA.totalRARuns,
        irCalls: cold?.compileCalls ?? 0, insns: stats.insnsExecuted, promotions: stats.promotedEntries,
        linkedHits: linked?.hits ?? 0, preRA: preRA.mode, reuse: preRA.reuseHits,
      });
    }
  }
  async function finish(vm) {
    sample(vm, 'exit');
    let z2Delta, z4PressureDelta;
    if (stock) {
      const last = samples.at(-1);
      if ((await vm.stop()).code || !last.enabled || !(last.compiled > 0) || last.failed !== 0)
        throw Error('Upstream execution failed');
    } else {
      await vm.close();
      const exec = vm.executionStats;
      const s = exec.stats;
      if (exec.mode !== mode || !(exec.calls > 0) || exec.preRA.mode !== (pre ? 3 : 0) ||
          s.rollbackFailed !== 0 || s.registerWhileBusyViolations !== 0 || s.fixtureCirExports !== 0 ||
          (mode === 'hybrid' ? !(s.insnsExecuted > 0 && s.realFexCirExports > 0 && s.promotedEntries > 0)
            : s.insnsExecuted !== 0))
        throw Error('Invalid execution evidence: ' + JSON.stringify(samples));
      if (z2Run) {
        const unsupported = pressure && samples.at(-2)?.stage === 'pressure-unsupported';
        const completed = samples.filter(s => /^python[0-5]$/.test(s.stage)).length;
        const expected = ['shell'];
        for (let i = 0; i < completed; ++i) {
          if (pressurePc) expected.push('pcReady' + i);
          expected.push('python' + i);
        }
        if (unsupported) {
          if (pressurePc && samples.at(-3)?.stage === 'pcReady' + completed)
            expected.push('pcReady' + completed);
          expected.push('pressure-unsupported');
        }
        expected.push('exit');
        if (completed > (pressure ? 6 : 3) || (!unsupported && completed !== (pressure ? 6 : 3)) ||
            samples.map(s => s.stage).join(',') !== expected.join(','))
          throw Error('Incomplete Z2 samples: ' + JSON.stringify(samples.map(s => s.stage)));
        const last = completed ? samples.find(s => s.stage === 'python' + (completed - 1)) : samples[0];
        const third = completed >= 3 ? samples.find(s => s.stage === 'python2') : null;
        z2Delta = third ? diffZ2(samples[0].z2, third.z2) : null;
        if (pressure) z4PressureDelta = unsupported ? null : diffZ2(samples[0].z2, last.z2);
      }
    }
    const branch = globalThis.branchPolicy?.snapshot();
    const drafts = globalThis.restaging && globalThis.restaging.snapshot();
    if (globalThis.makePolicy && !drafts?.bypass) throw Error('Inactive restaging policy');
    if (globalThis.branchPolicy && !branch.first) throw Error('Inactive branch policy');
    if (globalThis.restaging) globalThis.restaging.clear();
    return { profile, samples, stock, branch, drafts, ...(z2Run ? { z2Mask, z2Delta } : {}),
      ...(pressure ? { z4PressureDelta } : {}) };
  }
  return { createKernel, options, sample, finish, bind };
}
