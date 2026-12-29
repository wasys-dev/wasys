// SPDX-License-Identifier: MIT
// Compare python.jsonl artifacts from separate fixed and natural CI jobs.
// Usage: node runner/compare-pressure-pc.mjs fixed.jsonl natural.jsonl
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
const keys = ['installed', 'released', 'fullRejects', 'jitCalls', 'decodes', 'hits',
  'misses', 'rebindHits', 'linkedHits'];
assert.equal(process.argv.length, 4, 'expected fixed and natural JSONL paths');

async function readArm(path, arm) {
  const rows = (await readFile(path, 'utf8')).split('\n').filter(s => s.trim()).map(s => JSON.parse(s));
  const matches = rows.filter(r => r.pressurePc);
  assert.equal(matches.length, 1, arm + ': expected exactly one pressure PC result');
  const r = matches[0], p = r.pressurePc;
  assert.equal(r.mode, 'z4');
  assert.equal(p.arm, arm);
  assert.ok(['persistent-driver', 'per-run-wrapper'].includes(p.fixture), arm + ': missing fixture');
  assert.ok(['verified', 'unsupported'].includes(p.status));
  assert.ok(typeof r.id === 'string' && r.id);
  assert.equal(r.code, 0);
  assert.equal(r.compilerClosed, true);
  assert.equal(r.active, 0);
  assert.equal(r.installed, r.released);
  assert.ok(Array.isArray(p.rounds) && Array.isArray(p.records));
  for (const [i, round] of p.rounds.entries()) {
    assert.equal(round.round, i + 1);
    for (const k of keys) assert.ok(Number.isSafeInteger(round[k]) && round[k] >= 0, arm + ': ' + k);
  }
  if (p.status === 'verified') {
    assert.equal(p.records.length, 6);
    assert.equal(p.rounds.length, 6);
    assert.equal(new Set(p.records.map(v => v.pid)).size, 6);
    assert.equal(r.pressure?.saturated, false, arm + ': saturated or missing pressure evidence');
    for (const k of keys) {
      assert.equal(p.rounds2to6?.[k], p.rounds.slice(1).reduce((sum, v) => sum + v[k], 0),
        arm + ': invalid round total ' + k);
    }
  }
  return { image: r.id, ...p };
}
const fixed = await readArm(process.argv[2], 'fixed');
const natural = await readArm(process.argv[3], 'natural');
assert.equal(fixed.image, natural.image, 'different image identities');
assert.equal(fixed.fixture, natural.fixture, 'different pressure fixtures');
const report = { fixture: fixed.fixture, fixed: { status: fixed.status, reason: fixed.reason, rounds2to6: fixed.rounds2to6 },
  natural: { status: natural.status, reason: natural.reason, rounds2to6: natural.rounds2to6 } };
if (fixed.status !== 'verified' || natural.status !== 'verified') {
  console.log('Z4_PRESSURE_PC_COMPARISON', JSON.stringify({ ...report, status: 'unsupported' }));
  process.exitCode = 77;
} else {
  assert.equal(fixed.records[0].exe, natural.records[0].exe, 'different ELF paths');
  const diff = (a, b) => Object.fromEntries(keys.map(k => [k, b[k] - a[k]]));
  console.log('Z4_PRESSURE_PC_COMPARISON', JSON.stringify({ ...report, status: 'verified',
    naturalMinusFixed: diff(fixed.rounds2to6, natural.rounds2to6),
    roundsNaturalMinusFixed: natural.rounds.slice(1).map((r, i) =>
      ({ round: i + 2, ...diff(fixed.rounds[i + 1], r) })) }));
}
