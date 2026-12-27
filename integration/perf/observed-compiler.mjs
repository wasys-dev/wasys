// SPDX-License-Identifier: MIT

const BRANCH_PAGE_FLAG = 0x01000000;

function newMetric() {
  return {
    calls: 0,
    throws: 0,
    statusCounts: Object.create(null),
    successfulCalls: 0,
    successfulOutputBytes: 0,
    elapsedMs: 0,
  };
}

function newTimerMetric() {
  return {calls: 0, throws: 0, elapsedMs: 0};
}

function nowMs() {
  try {
    const clock = globalThis.performance;
    if (typeof clock?.now === 'function') {
      const value = clock.now();
      if (Number.isFinite(value)) return value;
    }
  } catch {
    // Timing is diagnostic only. Fall through to the portable wall clock.
  }
  return Date.now();
}

function addStatus(metric, result) {
  let key = 'non-number';
  if (typeof result === 'number') {
    if (!Number.isFinite(result)) key = 'non-finite';
    else if (result === 5) key = 'needBranchPage';
    else if (result >= 8) key = 'ok';
    else if (result > 0) key = 'shortPositive';
    else key = String(result);
  }
  metric.statusCounts[key] = (metric.statusCounts[key] ?? 0) + 1;
  if (typeof result === 'number' && Number.isFinite(result) && result >= 8) {
    metric.successfulCalls++;
    metric.successfulOutputBytes += result;
  }
}

function snapshotMetric(metric) {
  const statusCounts = {};
  for (const key of Object.keys(metric.statusCounts).sort()) {
    statusCounts[key] = metric.statusCounts[key];
  }
  return {
    calls: metric.calls,
    throws: metric.throws,
    statusCounts,
    successfulCalls: metric.successfulCalls,
    successfulOutputBytes: metric.successfulOutputBytes,
    elapsedMs: Number(metric.elapsedMs.toFixed(3)),
  };
}

function snapshotTimerMetric(metric) {
  return {
    available: metric.available,
    calls: metric.calls,
    throws: metric.throws,
    elapsedMs: Number(metric.elapsedMs.toFixed(3)),
  };
}

function timeCall(metrics, original, thisArg, args, includeStatus) {
  for (const metric of metrics) metric.calls++;
  const started = nowMs();
  let finished = started;
  try {
    const result = Reflect.apply(original, thisArg, args);
    finished = nowMs();
    if (includeStatus) {
      for (const metric of metrics) addStatus(metric, result);
    }
    return result;
  } catch (error) {
    finished = nowMs();
    for (const metric of metrics) metric.throws++;
    throw error;
  } finally {
    const elapsed = finished - started;
    if (Number.isFinite(elapsed) && elapsed >= 0) {
      for (const metric of metrics) metric.elapsedMs += elapsed;
    }
  }
}

function branchPageVariant(args) {
  const raw = args[10];
  const flags = typeof raw === 'bigint' ? Number(raw) : raw;
  if (typeof flags !== 'number' || !Number.isFinite(flags)) return 'unknownFlags';
  return (flags & BRANCH_PAGE_FLAG) !== 0 ? 'staged' : 'declinedFallback';
}

function snapshotRecord(record) {
  return Object.fromEntries(
    Object.entries(record).map(([name, metric]) => [name, snapshotMetric(metric)]),
  );
}

/** Observe synchronous compiler imports without changing their call contract. */
export function observeCompiler() {
  const singlePage = newMetric();
  const twoPage = newMetric();
  const twoPageVariants = {
    staged: newMetric(),
    declinedFallback: newMetric(),
    unknownFlags: newMetric(),
  };
  const branchPageRequest = {
    calls: 0,
    nonzeroReturns: 0,
    throws: 0,
    elapsedMs: 0,
  };
  const jitTimers = {
    kw_host_jit_install: {...newTimerMetric(), available: false},
    kw_host_jit_compile: {...newTimerMetric(), available: false},
    kw_host_jit_free: {...newTimerMetric(), available: false},
  };
  const hookAvailability = {
    singlePage: false,
    twoPage: false,
    branchPageRequest: false,
  };
  const instrumented = new WeakSet();

  function wrap(target, key, metricsForArgs, includeStatus) {
    if (!target || typeof target[key] !== 'function') return false;
    const original = target[key];
    if (instrumented.has(original)) return true;
    const proxy = new Proxy(original, {
      apply(fn, thisArg, args) {
        return timeCall(metricsForArgs(args), fn, thisArg, args, includeStatus);
      },
    });
    try {
      if (!Reflect.set(target, key, proxy)) return false;
    } catch {
      return false;
    }
    instrumented.add(proxy);
    return true;
  }

  function extraImports(imports, _kernel) {
    const wafex = imports?.wafex;
    hookAvailability.singlePage = wrap(wafex, 'compile_snapshot', () => [singlePage], true);
    hookAvailability.twoPage = wrap(wafex, 'compile_snapshot_2page', (args) => [
      twoPage,
      twoPageVariants[branchPageVariant(args)],
    ], true);

    if (wafex && typeof wafex.get_requested_branch_page === 'function') {
      const original = wafex.get_requested_branch_page;
      if (instrumented.has(original)) {
        hookAvailability.branchPageRequest = true;
      } else {
        const proxy = new Proxy(original, {
          apply(fn, thisArg, args) {
            branchPageRequest.calls++;
            const started = nowMs();
            let finished = started;
            try {
              const result = Reflect.apply(fn, thisArg, args);
              finished = nowMs();
              if ((typeof result === 'bigint' && result !== 0n) ||
                  (typeof result === 'number' && Number.isFinite(result) && result !== 0)) {
                branchPageRequest.nonzeroReturns++;
              }
              return result;
            } catch (error) {
              finished = nowMs();
              branchPageRequest.throws++;
              throw error;
            } finally {
              const elapsed = finished - started;
              if (Number.isFinite(elapsed) && elapsed >= 0) branchPageRequest.elapsedMs += elapsed;
            }
          },
        });
        try {
          if (Reflect.set(wafex, 'get_requested_branch_page', proxy)) {
            instrumented.add(proxy);
            hookAvailability.branchPageRequest = true;
          }
        } catch {
          // This optional observer must not make an otherwise valid import set fail.
        }
      }
    }

    const unkernel = imports?.unkernel;
    for (const name of Object.keys(jitTimers)) {
      const metric = jitTimers[name];
      metric.available = wrap(unkernel, name, () => [metric], false);
    }
  }

  function snapshot() {
    return {
      available: {...hookAvailability},
      singlePage: snapshotMetric(singlePage),
      twoPage: snapshotMetric(twoPage),
      twoPageVariants: snapshotRecord(twoPageVariants),
      branchPageRequest: {
        calls: branchPageRequest.calls,
        nonzeroReturns: branchPageRequest.nonzeroReturns,
        throws: branchPageRequest.throws,
        elapsedMs: Number(branchPageRequest.elapsedMs.toFixed(3)),
      },
      jit: Object.fromEntries(
        Object.entries(jitTimers).map(([name, metric]) => [name, snapshotTimerMetric(metric)]),
      ),
    };
  }

  return {extraImports, snapshot};
}
