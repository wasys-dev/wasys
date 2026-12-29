// SPDX-License-Identifier: MIT
// Read-only adapter for the Z2 v2 diagnostic ABI (kwfex 7248c48a, W597).
// Call with the same instance and memory at both boundaries. Enable Z2 before
// the first snapshot; do not reset or toggle it between snapshots.
// All outputs are JSON-safe. NR/option keys are decimal strings, including
// values outside the safe Number range. Counters must fit in a safe Number.

const MAX = BigInt(Number.MAX_SAFE_INTEGER);

function counter(value, label) {
  if (value > MAX) throw Error('Z2 counter exceeds safe integer: ' + label);
  return Number(value);
}

function words(kernel, memory, name, length) {
  const exports = kernel?.exports ?? kernel;
  const fn = exports?.[name];
  if (typeof fn !== 'function') throw Error('Missing Z2 export: ' + name);
  const raw = fn();
  // wasm32 may expose a signed i32 pointer; wasm64 returns a BigInt.
  const ptr = typeof raw === 'number' && raw < 0 && raw >= -2147483648
    ? raw >>> 0 : Number(raw);
  const buffer = memory?.buffer;
  if (!Number.isSafeInteger(ptr) || ptr <= 0 || !buffer ||
      ptr > buffer.byteLength - length * 8)
    throw Error('Invalid Z2 memory range: ' + name);
  const view = new DataView(buffer, ptr, length * 8);
  return Array.from({ length }, (_, i) => view.getBigUint64(i * 8, true));
}

function counters(kernel, memory, name, length) {
  return words(kernel, memory, name, length).map((v, i) => counter(v, name + '[' + i + ']'));
}

// The NR tables keep the first eight distinct keys until reset; overflow is
// a count of unrecorded events, not a ninth key or a count of distinct keys.
function nrTable(raw, start, overflowIndex) {
  const entries = [];
  const seen = new Set();
  for (let i = 0; i < 8; ++i) {
    const key = raw[start + i * 2].toString();
    const count = counter(raw[start + i * 2 + 1], 'NR count');
    if (!count) continue;
    if (seen.has(key)) throw Error('Duplicate Z2 NR key: ' + key);
    seen.add(key);
    entries.push({ key, count });
  }
  return { entries, overflow: counter(raw[overflowIndex], 'NR overflow') };
}

export function readZ2(kernel, memory) {
  const read = (name, length) => counters(kernel, memory, 'kwfex_abi10_' + name, length);
  const stats = read('evict_diag_stats', 32);
  const meta = read('evict_diag_meta', 8);
  if (meta[0] !== 2) throw Error('Unsupported Z2 ABI version: ' + meta[0]);
  const sync = read('evict_diag_sync_stats', 24);
  const cgNrs = read('evict_diag_cg_nrs', 16);
  const reasons = read('inv_reason_counts', 8);
  const rawNr = words(kernel, memory, 'kwfex_abi10_flush_nr_diag', 51);
  const nr = {
    signalOther: nrTable(rawNr, 0, 16),
    kwriteWildcard: nrTable(rawNr, 17, 33),
    prctlWildcardOptions: nrTable(rawNr, 34, 50),
  };
  return { version: meta[0], enabled: stats[0] === 1, stats, meta, sync, cgNrs, reasons, nr };
}

function check(condition, message) {
  if (!condition) throw Error('Invalid Z2 interval: ' + message);
}

function delta(before, after, length, label) {
  check(Array.isArray(before) && Array.isArray(after) &&
    before.length === length && after.length === length, label + ' layout');
  return after.map((v, i) => {
    const old = before[i];
    check(Number.isSafeInteger(old) && old >= 0 && Number.isSafeInteger(v) && v >= old,
      label + '[' + i + '] decreased or is invalid (reset or changed instance?)');
    return v - old;
  });
}

function sum(values) {
  const total = values.reduce((a, b) => a + b, 0);
  check(Number.isSafeInteger(total), 'counter sum exceeds safe integer');
  return total;
}

function named(values, names, start = 0) {
  return Object.fromEntries(names.map((name, i) => [name, values[start + i]]));
}

function diffNr(before, after, label) {
  check(before && after && Array.isArray(before.entries) && Array.isArray(after.entries), label + ' layout');
  const counts = (table) => {
    const result = new Map();
    for (const { key, count } of table.entries) {
      check(typeof key === 'string' && !result.has(key) &&
        Number.isSafeInteger(count) && count > 0, label + ' invalid key or count');
      result.set(key, count);
    }
    return result;
  };
  const old = counts(before), next = counts(after);
  for (const [key, count] of old)
    check((next.get(key) ?? -1) >= count, label + ' lost or reset key ' + key);
  check(Number.isSafeInteger(before.overflow) && before.overflow >= 0 &&
    Number.isSafeInteger(after.overflow) && after.overflow >= before.overflow,
    label + ' overflow decreased');
  const entries = [];
  for (const [key, count] of next) {
    const change = count - (old.get(key) ?? 0);
    if (change) entries.push({ key, count: change });
  }
  return { entries, overflow: after.overflow - before.overflow };
}

export function diffZ2(before, after) {
  check(before?.version === 2 && after?.version === 2 &&
    before.enabled && after.enabled, 'Z2 must be enabled with ABI v2 at both boundaries');

  const s = delta(before.stats, after.stats, 32, 'stats');
  check(Array.isArray(before.meta) && Array.isArray(after.meta) &&
    before.meta.length === 8 && after.meta.length === 8, 'meta layout');
  const m = delta(before.meta.slice(0, 7), after.meta.slice(0, 7), 7, 'meta');
  const y = delta(before.sync, after.sync, 24, 'sync');
  const c = delta(before.cgNrs, after.cgNrs, 16, 'cgNrs');
  const r = delta(before.reasons, after.reasons, 8, 'reasons');
  check(before.meta[1] === after.meta[1] && before.meta[2] === after.meta[2],
    'capacity changed');
  // The live-tracked gauge may decrease. The maxima are lifetime high water
  // marks, so their deltas are not interval counts.
  check(s[4] === sum(s.slice(6, 10)), 'compile history partition');
  check(s[1] === s[4] + s[5] && s[1] === s[2] + s[3], 'install partition');
  check(s[6] === sum(s.slice(11, 17)) && s[8] === sum(s.slice(17, 22)) &&
    s[9] === sum(s.slice(24, 28)), 'install reason partition');
  check(s[2] === s[29] + s[30], 'persistent/transient partition');
  check(y[0] === sum(y.slice(1, 8)), 'flush-all reported reason partition');
  check(y[0] === y[10] + y[11], 'lifecycle hint partition');
  check(y[0] === sum(c.slice(0, 8)), 'last-syscall association partition');
  check(y[3] === c[8] + c[9], 'kwrite PFN-state hint partition');
  check(y[12] <= c[15], 'sync calls with flush exceed sync calls');

  return {
    installs: {
      calls: s[1], ok: s[2], failed: s[3], repeats: s[4], first: s[5],
      // The history labels are the producer's hints. A mixed sync can stamp
      // multiple handles with one hint; these are not causal retirement counts.
      repeatReasons: named(s, ['fullFlush', 'setConflict', 'invalidation', 'other'], 6),
      fullFlush: named(s, ['releaseAll', 'flushAllEvent', 'unbindAll', 'overflow', 'dataCache', 'untagged'], 11),
      invalidation: named(s, ['physical', 'virtual', 'kwrite', 'writableAlias', 'staleReplace'], 17),
      persistent: s[29], transient: s[30],
    },
    sync: {
      // Counts of retired entries. The seven reason buckets partition
      // flushAll only. They follow the C code's priority rules for a whole
      // sync; a bucket containing an event is not proof that event caused
      // every retirement in a mixed sync.
      flushAll: y[0],
      flushAllReported: named(y, ['pollOverflowObserved', 'unchangedGenAtLeast16Polls',
        'genChangedKwritePfnZero', 'genChangedWithFlushAllEvent',
        'genChangedWithOverflowEvent', 'genChangedOther', 'unchangedGenOther'], 1),
      range: y[8], physical: y[9],
      // Alternative views of flushAll, NOT additional retirements. These
      // use the last observed syscall and lifecycle hints, not causal NRs.
      lifecycleHint: { execExitOrMapping: y[10], other: y[11] },
      lastSyscallHint: named(c, ['ioctl16', 'vfork58', 'clone56Or435', 'execve59',
        'exit60Or231', 'sysinfo99', 'nanosleep35', 'other']),
      kwritePfnStateHint: { overflowed: c[8], notOverflowed: c[9] },
      callsWithFlushAll: y[12], calls: c[15],
      pollEvents: named(y, ['kwritePfnZero', 'kwriteTargetedPfn', 'kwriteRebindable',
        'flushAll', 'unbindAll', 'asSwitch', 'overflow', 'flushRange', 'writableAlias',
        'pollOverflowBatches'], 14),
      // Sync calls with a flush and a code-gen change, classified by the
      // producer's priority rules; not a count of all code-gen changes.
      codeGenBumpCallBuckets: named(c, ['kwritePfnZero', 'flushAll', 'overflow'], 12),
      lifetimeMax: { singleFlushAll: after.sync[13], overflowBatch: after.cgNrs[10],
        pollCallsInSync: after.cgNrs[11] },
    },
    // Event counts from ABI10's reason counters, not retired entries.
    reasonEvents: named(r, ['pureUnbindPgd', 'vforkSharedMm', 'wait4', 'kwriteRange',
      'kwriteWildcard', 'rangeUpgrade', 'unsafePendingWrite', 'unknownFull']),
    nrEvents: {
      signalOther: diffNr(before.nr.signalOther, after.nr.signalOther, 'signalOther'),
      kwriteWildcard: diffNr(before.nr.kwriteWildcard, after.nr.kwriteWildcard, 'kwriteWildcard'),
      prctlWildcardOptions: diffNr(before.nr.prctlWildcardOptions, after.nr.prctlWildcardOptions, 'prctlWildcardOptions'),
    },
    quality: {
      handleOutOfBounds: m[3], staleHandleMismatch: m[4], mixedFlushAndInvalidationCalls: m[5],
      pendingOverflows: m[6], historyOverflows: s[31], liveTrackedAtEnd: after.meta[7],
      mixedFlushAndInvalidationCallsSinceReset: after.meta[5],
      historyOverflowsSinceReset: after.stats[31],
    },
  };
}
