// SPDX-License-Identifier: MIT
import {createBoundedModuleReuse} from './baseline.mjs';

// Reconstruct identities from the baseline module policy, starting cold at
// each window. The trace has bytes, not live Module objects or publish events.
// Every cacheable miss is assumed to have been successfully published.
function identities({lengths, data, used}) {
  if (!(data instanceof Uint8Array) || !Number.isSafeInteger(used) ||
      used < 0 || used > data.byteLength || !Array.isArray(lengths) || lengths.length < 1000)
    throw Error('incomplete instance window');
  const ids = new Uint32Array(lengths.length);
  const owned = new Uint8Array(lengths.length + 1);
  const cache = createBoundedModuleReuse();
  let offset = 0;
  try {
    for (let i = 0; i < lengths.length; ++i) {
      const n = lengths[i];
      if (!Number.isSafeInteger(n) || n < 0 || offset + n > used)
        throw Error('invalid instance window length');
      const ticket = cache.lookup(data.subarray(offset, offset + n));
      offset += n;
      ids[i] = ticket.module || i + 1;
      if (!ticket.module && ticket.cacheable) {
        if (!cache.publish(ticket, ids[i])) throw Error('duplicate instance window admission');
        owned[ids[i]] = 1;
      }
    }
    if (offset !== used) throw Error('invalid instance window size');
    return {ids, owned};
  } finally {
    cache.clear();
  }
}

// A Fenwick tree of the last position of each identity gives the number of
// distinct identities between successive uses. Request lag is also reported.
function distribution(ids) {
  const n = ids.length;
  const tree = new Int32Array(n + 1);
  const last = new Uint32Array(n + 1);
  const frequency = new Uint32Array(n + 1);
  const order = [];
  const lag = {}, distance = {};
  let same = 0, aba = 0, abab = 0;
  function add(pos, delta) {
    for (; pos <= n; pos += pos & -pos) tree[pos] += delta;
  }
  function prefix(pos) {
    let sum = 0;
    for (; pos; pos -= pos & -pos) sum += tree[pos];
    return sum;
  }
  function bucket(hist, value) {
    const low = value ? 2 ** Math.floor(Math.log2(value)) : 0;
    const key = low < 2 ? String(low) : low + '-' + (2 * low - 1);
    hist[key] = (hist[key] ?? 0) + 1;
  }
  for (let i = 0; i < n; ++i) {
    const id = ids[i], prev = last[id];
    if (prev) {
      bucket(lag, i + 1 - prev);
      bucket(distance, order.length - prefix(prev));
      add(prev, -1);
    } else {
      order.push(id);
    }
    ++frequency[id];
    add(i + 1, 1);
    last[id] = i + 1;
    if (i && ids[i - 1] === id) ++same;
    if (i >= 2 && ids[i - 2] === id && ids[i - 1] !== id) {
      ++aba;
      if (i >= 3 && ids[i - 3] === ids[i - 1]) ++abab;
    }
  }
  return {order, frequency, report:{distinct:order.length, same, aba, abab,
    requestLag:lag, distinctDistance:distance}};
}

// Counts are based on each reconstructed module's occurrence count. Audit
// threshold T means the first audit occurs on use T; the first possible
// instance reuse is on use T+1, after the audited instance has been returned.
function opportunities(order, frequency, owned) {
  const occurrences = {first:0, second:0, third:0, fourth:0, fifthOrLater:0};
  const frequencyHistogram = {};
  let repeat = 0, ownedModules = 0;
  for (const id of order) {
    const count = frequency[id];
    ++occurrences.first;
    if (count >= 2) ++occurrences.second;
    if (count >= 3) ++occurrences.third;
    if (count >= 4) ++occurrences.fourth;
    occurrences.fifthOrLater += Math.max(0, count - 4);
    repeat += count - 1;
    frequencyHistogram[count] = (frequencyHistogram[count] ?? 0) + 1;
    ownedModules += owned[id];
  }
  const unownedModules = order.length - ownedModules;
  const thresholds = {};
  for (const threshold of [2, 3, 4, 8]) {
    let ownedAudits = 0, requestsBeforeAudit = 0, instancesSavedUpperBound = 0;
    for (const id of order) {
      if (!owned[id]) continue;
      const count = frequency[id];
      if (count >= threshold) ++ownedAudits;
      requestsBeforeAudit += Math.min(count, threshold - 1);
      instancesSavedUpperBound += Math.max(0, count - threshold);
    }
    thresholds[threshold] = {
      ownedAudits,
      totalAudits:ownedAudits + unownedModules,
      ownedAuditsAvoidedInWindow:ownedModules - ownedAudits,
      requestsBeforeAudit,
      instancesSavedUpperBound,
    };
  }
  let eagerInstancesSavedUpperBound = 0;
  for (const id of order)
    if (owned[id]) eagerInstancesSavedUpperBound += frequency[id] - 1;
  return {occurrences, frequencyHistogram, repeat, ownedModules, unownedModules,
    eagerInstancesSavedUpperBound, thresholds};
}

export function replayInstances(window) {
  const {ids, owned} = identities(window);
  const {order, frequency, report} = distribution(ids);
  return {start:window.start, count:ids.length, ...report,
    ...opportunities(order, frequency, owned),
    model:'cold window; successful publication; defer owned snapshots, audit unowned immediately',
    upperBoundAssumptions:'all owned modules eligible and resettable, immediate return, no instance eviction; no pre-window history',
  };
}
