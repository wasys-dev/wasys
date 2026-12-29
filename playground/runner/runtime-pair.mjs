// SPDX-License-Identifier: MIT
// CI-only. Select verified local artifacts, never a user-supplied module.
import { createTranslationCoverage } from './translation-coverage.mjs';
import { createDemandBranchPolicy } from './demand-branch.mjs';
export async function runtimePair(profile) {
  const stock = profile === 'upstream';
  const pre = profile === 'pre' || profile === 'restage';
  const coverage = profile === 'spans' ? createTranslationCoverage() : null;
  const demand = profile === 'demand' ? createDemandBranchPolicy() : null;
  // Only a policy hint. No CPU state, decoded bytes or page grants are shared.
  const churn = new Map();
  globalThis.observeSpan = coverage && ((pc, bytes) => coverage.observe(pc, bytes));
  globalThis.branchPolicy = demand;
  globalThis.chooseDraft = (args, bridge, linked) => {
    const pc = args[0];
    if (profile !== 'restage') return bridge.compileSnapshot(...args);
    // If two IR drafts for this PC have already fallen out of the resident
    // tier, stop repeatedly republishing. Use the existing linked compiler
    // on current bytes; MM checks and two-page negotiation are unchanged.
    const seen = churn.get(pc) ?? 0;
    if (seen >= 2) {
      t.bypass++;
      return linked(...args);
    }
    const r = bridge.compileSnapshot(...args);
    if (r === -5) {
      if (!seen && churn.size >= 65536) churn.delete(churn.keys().next().value);
      churn.set(pc, seen + 1);
    }
    return r;
  };
  const mode = pre || profile === 'post' ? 'hybrid' : 'jit';
  const sdk = pre ? 'session' : 'off';
  const module = async (file) => {
    const response = await fetch('/' + file + '.wasm');
    if (!response.ok) throw Error('Missing ' + file);
    return WebAssembly.compile(await response.arrayBuffer());
  };
  const [{ createKernel }, kernel, compiler] = await Promise.all([
    import('/' + sdk + '/@wasys-dev/unkernel/dist/web.mjs'),
    module(stock ? 'upstream32' : 'kernel32'),
    stock ? null : module('profile'),
  ]);
  if (WebAssembly.Module.imports(kernel).some((e) => e.module === 'wafex') === stock)
    throw Error('Unexpected CPU backend');
  const options = {
    cpus: 1, jit: true, cmdline: 'console=hvc0 rdinit=/init',
    ...(stock ? { kernel } : { wafexRuntime: { kernel, compiler, mode } }),
  };
  const samples = [];
  let readStats;
  function bind(kernel, memory) {
    readStats = () => {
      const e = kernel.exports;
      const read = (fn) => fn ? Array.from(new BigUint64Array(memory.buffer, Number(fn()), 32), Number) : [];
      const f = read(e.kwfex_abi10_flush_diag), b = read(e.kwfex_abi10_backend_stats);
      return { flushAll: f[0], byRange: f[1], byPhys: f[2], totalInvalidations: f[4], stale: f[5],
        rebind: f[6], asSwitch: f[10], flushAllCalls: f[11], kernelWrite: f[14], signals: f[16],
        dataFlush: f[17], unbind: f[28], mismatches: f[30], rejects: f[31], hits: b[12], misses: b[13],
        active: b[15], evictions: b[16], direct: b[26], resolves: b[27], resolved: b[28] };
    };
  }
  const t = globalThis.cpuTrace = {
    compilePathMs: 0, compilerMs: 0, adaptMs: 0, installMs: 0, moduleMs: 0, instanceMs: 0,
    freeMs: 0, installs: 0, bytes: 0, calls: 0, single: 0, secondPage: 0, branchRetry: 0,
    ir: 0, outputs: 0, instructions: 0, distinctPc: 0, reusedPc: 0, bypass: 0, branchDiscardMs: 0,
  };
  const pcs = new Set();
  let phase = 0, started = 0;
  const names = ['', 'generate', 'lower', 'serialize'];
  for (const name of names.slice(1)) {
    t[name + 'Ms'] = 0;
    t[name + 'Calls'] = 0;
  }
  globalThis.compilerStage = next => {
    if (next) {
      phase = next;
      started = performance.now();
    } else {
      const key = names[phase];
      t[key + 'Ms'] += performance.now() - started;
      t[key + 'Calls']++;
      phase = 0;
    }
  };
  function trace(imports) {
    const host = imports.unkernel;
    for (const [name, metric] of [['kw_host_jit_compile', 'installMs'], ['kw_host_jit_free', 'freeMs']]) {
      const raw = host[name];
      host[name] = (...args) => {
        const before = performance.now();
        const result = raw(...args);
        t[metric] += performance.now() - before;
        if (metric === 'installMs') {
          t.installs++;
          t.bytes += Number(args[1]);
        }
        return result;
      };
    }
    if (stock) return;
    for (const [name, two] of [['compile_snapshot', false], ['compile_snapshot_2page', true]]) {
      const raw = imports.wafex[name];
      imports.wafex[name] = (...args) => {
        const before = performance.now();
        const ret = raw(...args);
        t.compilePathMs += performance.now() - before;
        t.calls++;
        if (two) t.secondPage++;
        if (Number(args[two ? 9 : 6]) === 1) t.single++;
        if (ret === 5) t.branchRetry++;
        if (ret === -5) t.ir++;
        if (ret >= 8) {
          t.outputs++;
          t.instructions += new DataView(imports.env.memory.buffer).getUint32(Number(args[two ? 6 : 3]), true);
          if (pcs.has(args[0])) t.reusedPc++;
          else pcs.add(args[0]);
        }
        return ret;
      };
    }
  }
  function sample(vm, stage) {
    t.distinctPc = pcs.size;
    const timing = Object.fromEntries(Object.entries(t).map(([k,v]) => [k, Math.round(v * 10) / 10]));
    if (stock) {
      const { compiled, failed, enabled, compileMs } = vm.stats().jit;
      samples.push({ stage, timing, compiled, failed, enabled, compileMs });
    } else {
      const { calls, preRA, cold, stats, linked } = vm.executionStats;
      samples.push({
        stage, timing, jitCalls: calls, decodes: preRA.totalFrontendDecodes, ra: preRA.totalRARuns,
        backend: stage === 'exit' ? undefined : readStats(),
        evictions: stats.evictions, authRejects: stats.authRejects, invalidated: stats.invalidatedBeforeExec,
        branch: demand?.snapshot(), coverage: coverage?.checkpoint(),
        irCalls: cold?.compileCalls ?? 0, insns: stats.insnsExecuted, promotions: stats.promotedEntries,
        linkedHits: linked?.hits ?? 0, preRA: preRA.mode, reuse: preRA.reuseHits,
      });
    }
  }
  async function finish(vm) {
    sample(vm, 'exit');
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
    }
    if (!t.installs || (!stock && (!t.compilerMs || !t.moduleMs || !t.instanceMs || !t.calls)))
      throw Error('Missing trace: ' + JSON.stringify(t));
    if (phase || !t.generateMs || !t.lowerMs || !t.serializeMs) throw Error('Missing compiler samples');
    if (demand && !demand.snapshot().first) throw Error('Inactive branch policy');
    if (coverage && !samples[1].coverage.observations) throw Error('No observed spans');
    if (profile === 'restage' && !t.bypass) throw Error('Inactive draft policy');
    return { profile, samples, stock };
  }
  return { createKernel, options, sample, finish, trace, bind };
}
