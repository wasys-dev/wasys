// SPDX-License-Identifier: MIT

const MAX_COPY_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 150000;
const MAX_BUCKET = 8;
const PAGE_BYTES = 4096;
const MAX_PC = (1n << 64n) - 1n;

function hashBytes(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; ++i) hash = Math.imul(hash ^ bytes[i], 0x01000193);
  return hash >>> 0;
}

function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; ++i) if (a[i] !== b[i]) return false;
  return true;
}

const bucketNames = [
  'previousSamePc', 'previousOtherPcSameOffset', 'previousOtherPcDifferentOffset',
  'phaseSamePc', 'phaseOtherPcSameOffset', 'phaseOtherPcDifferentOffset', 'firstSeen',
];

function newPhase() {
  return {
    observations: 0, decodedBytes: 0, trackedObservations: 0,
    trackedDistinctPcs: 0, untrackedObservations: 0, untrackedBytes: 0,
    untrackedEntryLimit: 0, untrackedByteLimit: 0, untrackedHashBucketLimit: 0,
    buckets: Object.fromEntries(bucketNames.map(name => [name, {count: 0, bytes: 0}])),
    lengths: new Map(),
  };
}

// Diagnostic only. History contains exact owned byte copies, never guest views.
// A tracked entry is one (PC, byte sequence) pair; identical bytes share a copy.
export function createTranslationCoverage() {
  const byLength = new Map();
  const pcs = new Map();
  let phase = 0, entries = 0, copies = 0, copiedBytes = 0;
  let stats = newPhase();

  function lookup(bytes, hash) {
    const bucket = byLength.get(bytes.length)?.get(hash);
    return {bucket, record: bucket?.find(record => equalBytes(bytes, record.bytes))};
  }

  function untracked(reason, length) {
    ++stats.untrackedObservations;
    stats.untrackedBytes += length;
    ++stats[reason];
  }

  function observe(pc, bytes) {
    if (typeof pc !== 'bigint' || pc < 0n || pc > MAX_PC || !(bytes instanceof Uint8Array))
      throw new TypeError('observe requires an unsigned bigint PC and Uint8Array bytes');
    const length = bytes.byteLength;
    const offset = Number(pc & 4095n);
    if (!length || length > PAGE_BYTES - offset)
      throw new RangeError('observe requires a nonempty single-page instruction span');

    ++stats.observations;
    stats.decodedBytes += length;
    stats.lengths.set(length, (stats.lengths.get(length) ?? 0) + 1);

    let hash = hashBytes(bytes);
    let {bucket, record} = lookup(bytes, hash);
    if (!record) {
      if (entries >= MAX_ENTRIES) return untracked('untrackedEntryLimit', length);
      if (copiedBytes + length > MAX_COPY_BYTES) return untracked('untrackedByteLimit', length);
      if (bucket && bucket.length >= MAX_BUCKET) return untracked('untrackedHashBucketLimit', length);

      // Uint8Array.from also copies Node Buffers, whose slice would alias.
      // Reindex the owned copy if a shared input changed while it was read.
      const copy = Uint8Array.from(bytes);
      hash = hashBytes(copy);
      ({bucket, record} = lookup(copy, hash));
      if (!record) {
        if (bucket && bucket.length >= MAX_BUCKET) return untracked('untrackedHashBucketLimit', length);
        if (!bucket) {
          let hashes = byLength.get(length);
          if (!hashes) byLength.set(length, hashes = new Map());
          hashes.set(hash, bucket = []);
        }
        record = {bytes: copy, firstPhase: phase, pcs: new Map(), offsets: new Map()};
        bucket.push(record);
        ++copies;
        copiedBytes += length;
      }
    }

    const lastPhase = record.pcs.get(pc);
    if (lastPhase === undefined && entries >= MAX_ENTRIES) return untracked('untrackedEntryLimit', length);

    let name;
    if (lastPhase === phase) name = 'phaseSamePc';
    else if (lastPhase !== undefined) name = 'previousSamePc';
    else if (record.firstPhase < phase) {
      name = record.offsets.get(offset) < phase ? 'previousOtherPcSameOffset' : 'previousOtherPcDifferentOffset';
    } else if (record.pcs.size) {
      name = record.offsets.has(offset) ? 'phaseOtherPcSameOffset' : 'phaseOtherPcDifferentOffset';
    } else name = 'firstSeen';

    if (lastPhase === undefined) ++entries;
    record.pcs.set(pc, phase);
    if (!record.offsets.has(offset)) record.offsets.set(offset, phase);
    let pcInfo = pcs.get(pc);
    if (!pcInfo) pcs.set(pc, pcInfo = {lastPhase: -1});
    if (pcInfo.lastPhase !== phase) {
      pcInfo.lastPhase = phase;
      ++stats.trackedDistinctPcs;
    }
    ++stats.trackedObservations;
    ++stats.buckets[name].count;
    stats.buckets[name].bytes += length;
  }

  function checkpoint() {
    const {lengths, ...result} = stats;
    result.phase = phase;
    result.lengths = [...lengths].sort((a, b) => a[0] - b[0]).map(([length, count]) => ({length, count}));
    result.history = {entries, byteSequences: copies, copiedBytes, distinctPcs: pcs.size};
    // Upper bounds describe byte equality only, not a safe cache key or a
    // guarantee that a module can be reused in another execution context.
    const sum = (...names) => names.reduce((total, name) => ({
      count: total.count + result.buckets[name].count, bytes: total.bytes + result.buckets[name].bytes,
    }), {count: 0, bytes: 0});
    result.reuseUpperBound = {
      samePc: sum('previousSamePc', 'phaseSamePc'),
      differentPc: sum('previousOtherPcSameOffset', 'previousOtherPcDifferentOffset',
        'phaseOtherPcSameOffset', 'phaseOtherPcDifferentOffset'),
    };
    ++phase;
    stats = newPhase();
    return result;
  }

  return {observe, checkpoint};
}
