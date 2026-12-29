// SPDX-License-Identifier: MIT
// CI result summaries for the optional linked-block bridge. Counters are
// cumulative for one Linux boot; the Python stages delimit separate launches.
import {strict as assert} from 'node:assert';

const stages = ['shell','python0','python1','python2','exit'];
const phases = ['shell','cold','warm','warm','shutdown'];
const counters = ['lookups','hits','misses','stored','rejected','evictions','collisions'];
const gauges = ['entries','bytes','maxBytes','maxEntries'];

function count(value, label) {
  assert.ok(Number.isSafeInteger(value) && value >= 0, 'invalid ' + label);
  return value;
}

export function summarizeLinkedResults(result, times) {
  const enabled = result.profile === 'linked';
  assert.ok(enabled || result.profile === 'linked-base', 'unexpected linked profile');
  assert.equal(result.code, 0, 'linked guest exit');
  assert.equal(result.compilerClosed, true, 'linked compiler not closed');
  assert.deepEqual(result.samples.map(s => s.stage), stages, 'linked stage order');
  assert.equal(times.length, 3, 'missing Python wall times');
  times.forEach((ms, i) => count(ms, 'Python wall time ' + i));

  let previous;
  const segments = result.samples.map((sample, i) => {
    const label = result.profile + '/' + sample.stage;
    const calls = count(sample.memo?.calls, label + '.calls');
    const emitted = count(sample.memo?.emitted, label + '.emitted');
    const jitCalls = count(sample.jitCalls, label + '.jitCalls');
    assert.ok(emitted <= calls, label + ': emitted exceeds callbacks');
    if (previous) {
      assert.ok(calls >= previous.calls && emitted >= previous.emitted &&
        jitCalls >= previous.jitCalls, label + ': callback counters decreased');
    }
    const cache = sample.linkedBlock;
    if (enabled) {
      assert.ok(cache && typeof cache === 'object', label + ': missing linkedBlock');
      for (const key of [...counters, ...gauges]) count(cache[key], label + '.' + key);
      assert.equal(cache.lookups, cache.hits + cache.misses, label + ': lookup accounting');
      assert.ok(cache.lookups <= calls, label + ': more lookups than callbacks');
      assert.ok(cache.maxBytes > 0 && cache.maxEntries > 0 &&
        cache.bytes <= cache.maxBytes && cache.entries <= cache.maxEntries,
        label + ': cache capacity');
      if (previous) {
        for (const key of counters)
          assert.ok(cache[key] >= previous.cache[key], label + ': decreased ' + key);
        for (const key of ['maxBytes','maxEntries'])
          assert.equal(cache[key], previous.cache[key], label + ': changed ' + key);
      }
    } else {
      assert.ok(cache === undefined || cache === null, label + ': unexpected linkedBlock');
    }
    const delta = (value, before) => value - (previous ? before : 0);
    const byteCacheHits = enabled ? delta(cache.hits, previous?.cache?.hits) : null;
    const segment = {
      stage: sample.stage, phase: phases[i],
      // Time covers sending the command through its GOOD marker.
      wallMs: i >= 1 && i <= 3 ? times[i - 1] : null,
      callbacks: delta(calls, previous?.calls),
      jitCalls: delta(jitCalls, previous?.jitCalls),
      emitted: delta(emitted, previous?.emitted),
      byteCacheHits,
      // A bridge hit returns before WafexCompileSnapshot. This is the number
      // of native compiler calls skipped, not all JS snapshot callbacks.
      nativeCompilerCallsSkipped: byteCacheHits,
      lookups: enabled ? delta(cache.lookups, previous?.cache?.lookups) : null,
      stored: enabled ? delta(cache.stored, previous?.cache?.stored) : null,
      evictions: enabled ? delta(cache.evictions, previous?.cache?.evictions) : null,
      cacheBytes: enabled ? cache.bytes : null,
      cacheEntries: enabled ? cache.entries : null,
      // The bridge does not record the guest process that produced an entry.
      crossProcessHits: null,
    };
    previous = {calls, emitted, jitCalls, cache};
    return segment;
  });
  const last = result.samples.at(-1);
  for (const key of ['calls','emitted'])
    assert.equal(last.memo[key], result.reuse?.[key], 'linked exit ' + key);
  if (enabled) {
    assert.ok(last.linkedBlock.stored > 0 && last.linkedBlock.hits > 0,
      'linked: no stored entries or hits');
    assert.ok(segments.slice(2, 4).some(s => s.byteCacheHits > 0),
      'linked: no byte-cache hits during warm Python launches');
  }
  return {
    mode: result.profile,
    cacheEnabled: enabled,
    crossProcessAttribution: 'unavailable: bridge has no producer process identity',
    segments,
  };
}

export function summarizeLinkedRuns(runs) {
  const grouped = {};
  for (const mode of ['linked-base','linked']) {
    const selected = runs.filter(r => r.mode === mode);
    assert.ok(selected.length > 0, 'missing ' + mode + ' runs');
    grouped[mode] = stages.map((stage, i) => {
      const segments = selected.map(r => r.segments[i]);
      const sum = key => segments.reduce((n, s) => n + s[key], 0);
      return {
        stage, phase: phases[i], runs: segments.length,
        wallMs: i >= 1 && i <= 3 ? segments.map(s => s.wallMs) : null,
        callbacks: sum('callbacks'), jitCalls: sum('jitCalls'), emitted: sum('emitted'),
        byteCacheHits: mode === 'linked' ? sum('byteCacheHits') : null,
        nativeCompilerCallsSkipped: mode === 'linked' ? sum('nativeCompilerCallsSkipped') : null,
        crossProcessHits: null,
      };
    });
  }
  return grouped;
}
