// SPDX-License-Identifier: MIT
import {createBoundedModuleReuse as baseline} from './baseline.mjs';
import {createBoundedModuleReuse as candidate} from './candidate.mjs';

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
  const factories = {baseline, candidate};
  const history = {};
  function pass(arm) {
    const cache = factories[arm]();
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
  for (const arm of ['candidate', 'baseline', 'candidate', ...'ABBAABBAABBA'.split('').map(x => x === 'A' ? 'baseline' : 'candidate')]) {
    const row = pass(arm);
    const stats = row.stats;
    for (let i = 0; i < inputs.length; ++i)
      if (ref.hits[i] !== row.hits[i]) throw Error('different module at request ' + (start + i));
    for (const k of ['bytes','entries','admissions','hits','misses','evictions','oversized'])
      if (ref.stats[k] !== stats[k]) throw Error('different ' + k);
    const item = history[arm] ??= {ms:[], comparisons:stats.fullComparisons};
    item.ms.push(row.ms);
  }
  for (const item of Object.values(history)) {
    item.ms = item.ms.slice(-6);
    const sorted = [...item.ms].sort((a,b) => a - b);
    item.medianMs = (sorted[2] + sorted[3]) / 2;
  }
  return {start, count:inputs.length, used, hits:ref.stats.hits,
    evictions:ref.stats.evictions, oversized:ref.stats.oversized, history};
}
