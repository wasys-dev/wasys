// SPDX-License-Identifier: MIT
// CI-only. Select verified local artifacts, never a user-supplied module.
export async function runtimePair(profile) {
  const stock = profile === 'upstream';
  const pre = profile === 'pre';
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
    stock ? null : module('trial'),
  ]);
  if (WebAssembly.Module.imports(kernel).some((e) => e.module === 'wafex') === stock)
    throw Error('Unexpected CPU backend');
  const options = {
    cpus: 1, jit: true, cmdline: 'console=hvc0 rdinit=/init',
    ...(stock ? { kernel } : { wafexRuntime: { kernel, compiler, mode } }),
  };
  const samples = [];
  function sample(vm, stage) {
    if (stock) {
      const { compiled, failed, enabled } = vm.stats().jit;
      samples.push({ stage, compiled, failed, enabled });
    } else {
      const { calls, preRA, cold, stats, linked } = vm.executionStats;
      samples.push({
        stage, jitCalls: calls, decodes: preRA.totalFrontendDecodes, ra: preRA.totalRARuns,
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
    return { profile, samples, stock };
  }
  return { createKernel, options, sample, finish };
}
