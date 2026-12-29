// SPDX-License-Identifier: MIT
import {createBoundedModuleReuse as baseline} from './baseline.mjs';
import * as candidateModule from './candidate.mjs';

const candidate = candidateModule.createBoundedModuleReuse;
const candidateTicket = () => candidate({reuseHitTicket:true});

// After Linux shuts down, replay only the cache policy. A positive integer
// identifies the first admission. Zero records a miss. No guest time, Wasm
// compilation or additional instances are included in the measurements.
export function replay({start, lengths, data, used}) {
  let offset = 0;
  const inputs = lengths.map(n => {
    const view = new Uint8Array(data.buffer, offset, n);
    offset += n;
    return view;
  });
  if (offset !== used || inputs.length < 1000) throw Error('incomplete block window');
  const factories = {baseline, candidate, candidateTicket};
  const history = {};
  function pass(arm, factory = factories[arm]) {
    const cache = factory();
    const hits = new Uint32Array(inputs.length);
    const t0 = performance.now();
    for (let i = 0; i < inputs.length; ++i) {
      const ticket = cache.lookup(inputs[i]);
      if (ticket.module) hits[i] = ticket.module;
      else if (ticket.cacheable && !cache.publish(ticket, i + 1)) throw Error('duplicate admission');
    }
    const ms = performance.now() - t0;
    const stats = cache.snapshot();
    cache.clear();
    if (stats.lookupFailures || stats.lookups !== inputs.length) throw Error('bad lookup');
    return {ms, hits, stats};
  }
  const ref = pass('baseline');
  function check(row) {
    const stats = row.stats;
    for (let i = 0; i < inputs.length; ++i)
      if (ref.hits[i] !== row.hits[i]) throw Error('different module at request ' + (start + i));
    for (const k of ['bytes','entries','admissions','hits','misses','evictions','oversized'])
      if (ref.stats[k] !== stats[k]) throw Error('different ' + k);
  }
  // Keep the original baseline/candidate warmup and ABBA windows as the
  // subsequence. Each arm appears twice in each position of the six triplets.
  const warmup = ['candidate', 'candidateTicket', 'baseline', 'candidateTicket', 'candidate'];
  const names = {A:'baseline', B:'candidate', C:'candidateTicket'};
  const measured = ['ABC', 'CBA', 'ACB', 'BAC', 'CAB', 'BCA']
    .flatMap(order => [...order].map(x => names[x]));
  for (const arm of [...warmup, ...measured]) {
    const row = pass(arm);
    check(row);
    const stats = row.stats;
    const item = history[arm] ??= {ms:[], comparisons:stats.fullComparisons};
    item.ms.push(row.ms);
  }
  for (const item of Object.values(history)) {
    item.ms = item.ms.slice(-6);
    const sorted = [...item.ms].sort((a,b) => a - b);
    item.medianMs = (sorted[2] + sorted[3]) / 2;
  }
  const result = {start, count:inputs.length, used, hits:ref.stats.hits,
    evictions:ref.stats.evictions, oversized:ref.stats.oversized, history};
  // Optional CI instrumentation uses a separate copy of the candidate, so
  // counters do not affect any timed pass. See the workflow injection contract:
  // {createBoundedModuleReuse, reset, snapshot} on candidateModule.replayDiagnostics.
  const diagnostic = candidateModule.replayDiagnostics;
  if (diagnostic) {
    result.diagnostics = {};
    for (const arm of ['candidate', 'candidateTicket']) {
      diagnostic.reset();
      const factory = () => diagnostic.createBoundedModuleReuse(
        arm === 'candidateTicket' ? {reuseHitTicket:true} : undefined);
      check(pass(arm, factory));
      result.diagnostics[arm] = diagnostic.snapshot();
    }
  }
  return result;
}
