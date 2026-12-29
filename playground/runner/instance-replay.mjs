// SPDX-License-Identifier: MIT
import {createBoundedModuleReuse} from './baseline.mjs';
import {createBoundedInstanceReuse as baseline} from './baseline-instance.mjs';
import {createBoundedInstanceReuse as candidate} from './candidate-instance.mjs';

// This is a small synthetic MIC block, not a captured guest module. Its run
// function returns the old cell XOR the initial sentinel and then dirties it.
const sentinel = [0x42, 0x80, 0x80, 0x80, 0x80, 0x10];
const body = [0, 0x23, 0, ...sentinel, 0x85, 0x42, 1, 0x24, 0, 0x0b];
const section = (id, bytes) => [id, bytes.length, ...bytes];
const micBytes = Uint8Array.from([
  0, 97, 115, 109, 1, 0, 0, 0,
  ...section(1, [1, 0x60, 0, 1, 0x7e]),
  ...section(2, [1, 3, 101, 110, 118, 6, 109, 101, 109, 111, 114, 121, 2, 0, 1]),
  ...section(3, [1, 0]),
  ...section(6, [1, 0x7e, 1, ...sentinel, 0x0b]),
  ...section(7, [1, 3, 114, 117, 110, 0, 0]),
  ...section(10, [1, body.length, ...body]),
]);

// Replay the module policy with unique admission IDs. The captured window
// contains bytes, not live Module objects or publication/release events.
function identities({lengths, data, used}) {
  if (!(data instanceof Uint8Array) || !Number.isSafeInteger(used) ||
      used < 0 || used > data.byteLength || !Array.isArray(lengths) || lengths.length < 1000)
    throw Error('incomplete instance window');
  const ids = new Uint32Array(lengths.length);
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
      if (!ticket.module && ticket.cacheable && !cache.publish(ticket, ids[i]))
        throw Error('duplicate instance window admission');
    }
    if (offset !== used) throw Error('invalid instance window size');
    return ids;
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

function prepare(factory, modules) {
  const pool = factory({maxEntries:256, resetMIC:true});
  const env = {memory:new WebAssembly.Memory({initial:1})};
  const instantiate = module => new WebAssembly.Instance(module, {env});
  const expected = new Array(modules.length);
  try {
    for (let i = 0; i < modules.length; ++i) {
      const module = modules[i];
      for (let attempt = 0; attempt < 8; ++attempt) {
        const instance = pool.acquire(module, micBytes, false, instantiate, true);
        if (typeof instance.exports.r !== 'function') {
          if (pool.release(module, instance)) throw Error('unresettable MIC admitted');
          continue;
        }
        if (instance.exports.run() !== 0n || !pool.release(module, instance))
          throw Error('cannot warm MIC');
        expected[i] = instance;
        break;
      }
      if (!expected[i]) throw Error('MIC promotion unavailable');
    }
    return {pool, instantiate, expected};
  } catch (error) {
    pool.clear();
    throw error;
  }
}

// Every selected identity is warmed, and each checkout is immediately
// returned. The untimed pass dirties the cell to verify the actual reset.
function exercise(arm, modules, sequence, dirty) {
  const {pool, instantiate, expected} = arm;
  const before = pool.snapshot();
  for (const id of sequence) {
    const module = modules[id];
    const instance = pool.acquire(module, micBytes, false, instantiate, true);
    if (instance !== expected[id] || (dirty && instance.exports.run() !== 0n) ||
        !pool.release(module, instance)) throw Error('incorrect MIC checkout');
  }
  const after = pool.snapshot();
  if (after.hits - before.hits !== sequence.length ||
      after.micResetHits - before.micResetHits !== sequence.length ||
      after.misses !== before.misses || after.micFailures !== before.micFailures)
    throw Error('incorrect MIC reset count');
}

export function replayInstances(window) {
  if (window.start !== 1200000) return {start:window.start, skipped:true};
  const ids = identities(window);
  const {order, frequency, report} = distribution(ids);
  // Select at most 256 real identities by frequency. Others contribute to
  // the opportunity distribution only; filtering does not claim adjacency.
  const selected = [...order].sort((a, b) => frequency[b] - frequency[a] || a - b).slice(0, 256);
  const dense = new Int32Array(ids.length + 1).fill(-1);
  selected.forEach((id, i) => { dense[id] = i; });
  const sequence = Uint16Array.from(Array.from(ids, id => dense[id]).filter(id => id >= 0));
  const modules = selected.map(() => new WebAssembly.Module(micBytes));
  const arms = {};
  const history = {baseline:[], candidate:[]};
  const repetitions = 8;
  try {
    arms.baseline = prepare(baseline, modules);
    arms.candidate = prepare(candidate, modules);
    exercise(arms.baseline, modules, sequence, true);
    exercise(arms.candidate, modules, sequence, true);
    for (const name of 'ABBAABBAABBA'.split('').map(x => x === 'A' ? 'baseline' : 'candidate')) {
      const t0 = performance.now();
      for (let i = 0; i < repetitions; ++i) exercise(arms[name], modules, sequence, false);
      history[name].push((performance.now() - t0) / repetitions);
    }
  } finally {
    for (const arm of Object.values(arms)) arm.pool.clear();
  }
  const timings = {};
  for (const [name, ms] of Object.entries(history)) {
    const sorted = [...ms].sort((a, b) => a - b);
    const medianMs = (sorted[2] + sorted[3]) / 2;
    timings[name] = {ms, medianMs, nsPerCheckout:medianMs * 1e6 / sequence.length};
  }
  return {start:window.start, count:ids.length, ...report, proxy:{
    kind:'warmed immediate-release MIC; synthetic Wasm, not guest runtime',
    selectedIdentities:selected.length, selectedRequests:sequence.length,
    omittedRequests:ids.length - sequence.length, repetitions, timings,
  }};
}
