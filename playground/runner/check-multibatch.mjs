// SPDX-License-Identifier: MIT
// CI: node runner/check-multibatch.mjs python.jsonl
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

assert(process.argv[2], 'pass the Python JSONL file');
const rows = (await readFile(process.argv[2], 'utf8')).trim().split('\n').map(line => JSON.parse(line));
const modes = ['upstream', 'playground', 'drain'];
assert.equal(rows.length, modes.length);
assert.deepEqual(rows.map(r => r.mode).sort(), [...modes].sort(), 'one result per mode');
const id = rows[0].id;
assert(typeof id === 'string' && id.length > 0, 'missing image identity');

const stages = ['shell', 'python0', 'python1', 'python2', 'exit'];
const keys = ['flushAll', 'pollOverflows', 'totalEvents', 'rebind', 'decodes', 'jitCalls'];
function counter(value, label) {
  assert(Number.isSafeInteger(value) && value >= 0, 'invalid counter: ' + label);
  return value;
}
function counters(sample, stock) {
  if (stock) {
    assert.equal(sample.enabled, true, 'upstream JIT disabled');
    assert.equal(sample.failed, 0, 'upstream JIT failed');
    // Upstream does not export the Wafex backend counters.
    return {...Object.fromEntries(keys.map(key => [key, null])),
      upstreamCompiled:counter(sample.compiled, 'upstream compiled')};
  }
  const out = {};
  for (const key of keys) {
    const value = key === 'decodes' || key === 'jitCalls' ? sample[key] : sample.backend?.[key];
    // Exit is sampled after the kernel is no longer readable.
    out[key] = value === undefined && sample.stage === 'exit' && !['decodes', 'jitCalls'].includes(key)
      ? null : counter(value, sample.stage + '.' + key);
  }
  return out;
}
function delta(a, b) {
  const out = {};
  for (const key of Object.keys(a)) {
    if (a[key] === null || b[key] === null) { out[key] = null; continue; }
    assert(b[key] >= a[key], 'counter decreased: ' + key);
    out[key] = b[key] - a[key];
  }
  return out;
}

for (const mode of modes) {
  const row = rows.find(r => r.mode === mode);
  const stock = mode === 'upstream';
  assert.equal(row.profile, mode);
  assert.equal(row.stock, stock);
  assert.equal(row.id, id, 'image changed between arms');
  assert.equal(row.code, 0, 'guest did not exit cleanly');
  assert(Number.isFinite(row.shellMs) && row.shellMs >= 0);
  assert(Array.isArray(row.times) && row.times.length === 3 &&
    row.times.every(t => Number.isFinite(t) && t >= 0));
  if (!stock) {
    assert.equal(row.compilerClosed, true);
    assert.equal(row.active, 0);
    assert(counter(row.installed, 'installed') > 0);
    assert.equal(row.released, row.installed, 'slot leak');
  }
  assert.deepEqual(row.samples.map(s => s.stage), stages);
  const counts = row.samples.map(s => counters(s, stock));
  for (let i = 1; i < counts.length; ++i) delta(counts[i - 1], counts[i]);
  assert(stock ? counts.at(-1).upstreamCompiled > 0 : counts.at(-1).jitCalls > 0,
    'no JIT evidence');
  console.log(JSON.stringify({mode, image:id, shellMs:row.shellMs, times:row.times,
    shellToPython2:delta(counts[0], counts[3]),
    processes:stages.slice(1, 4).map((stage, i) => ({stage, delta:delta(counts[i], counts[i + 1])})),
    shutdown:{code:row.code, compilerClosed:row.compilerClosed, installed:row.installed,
      released:row.released, active:row.active, afterPython2:delta(counts[3], counts[4])}}));
}
