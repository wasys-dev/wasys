// SPDX-License-Identifier: MIT
// Experimental, per-compiler warm replay. The caller must use this wrapper as
// the sole owner of the compiler's branch-page staging interface.
const MAX_CALLS = 32768;
const MAX_TRACE_BYTES = 128 * 1024 * 1024;
const MAX_ENTRIES = 4096;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const MAX_PC_VARIANTS = 8;
const MAX_INPUT = 4096;

const compare = globalThis.Buffer?.compare;
function equalBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  if (compare) return compare(a, b) === 0;
  for (let i = 0; i < a.byteLength; ++i) if (a[i] !== b[i]) return false;
  return true;
}
function ordinaryBytes(value) {
  if (!(value instanceof Uint8Array)) return false;
  try {
    const buffer = value.buffer;
    return Object.prototype.toString.call(buffer) === '[object ArrayBuffer]' &&
      value.byteOffset <= buffer.byteLength &&
      value.byteLength <= buffer.byteLength - value.byteOffset;
  } catch { return false; }
}
function copyBytes(value) {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value); // Buffer.slice() would retain the caller's backing store.
  return copy;
}

// Only the plain, serializable options used by the compiler are eligible.
// Tagged values distinguish missing/undefined, bigint, -0, and strings.
function optionsInfo(args) {
  if (args.length === 4) return {signature:'absent', cold:false};
  if (args.length !== 5) return null;
  const options = args[4];
  if (options === undefined) return {signature:'undefined', cold:false, options};
  if (!options || Object.getPrototypeOf(options) !== Object.prototype) return null;
  const keys = Reflect.ownKeys(options);
  if (keys.length > 32 || keys.some(k => typeof k !== 'string' || k.length > 128)) return null;
  const fields = [];
  const copy = {};
  let cold = false;
  for (const key of keys.sort()) {
    const d = Object.getOwnPropertyDescriptor(options, key);
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) return null;
    const v = d.value;
    let tag;
    if (v === null) tag = ['null'];
    else if (v === undefined) tag = ['undefined'];
    else if (typeof v === 'boolean') tag = ['boolean', v];
    else if (typeof v === 'string' && v.length <= 256) tag = ['string', v];
    else if (typeof v === 'number' && Number.isFinite(v))
      tag = ['number', Object.is(v, -0) ? '-0' : String(v)];
    else if (typeof v === 'bigint' && v >= -(1n << 64n) && v < (1n << 64n))
      tag = ['bigint', String(v)];
    else return null;
    fields.push([key, tag]);
    Object.defineProperty(copy, key, {value:v, enumerable:true, writable:true, configurable:true});
    if (key === 'coldTrial') cold = v === true;
  }
  return {signature:JSON.stringify(fields), cold, options:copy};
}

function callInfo(args, page) {
  if (!Array.isArray(args) || (args.length !== 4 && args.length !== 5)) return null;
  const [pc, input, limit, pages] = args;
  if (typeof pc !== 'bigint' || pc < 0n || pc >= (1n << 47n) ||
      !ordinaryBytes(input) || input.byteLength === 0 || input.byteLength > MAX_INPUT ||
      !Number.isSafeInteger(limit) || limit <= 0 || limit > 256 ||
      !Number.isSafeInteger(pages) || pages <= 0 || pages > 262144) return null;
  const options = optionsInfo(args);
  if (!options) return null;
  if (page && (typeof page.base !== 'bigint' || page.base < 0n ||
      page.base >= (1n << 47n) || (page.base & 4095n) !== 0n ||
      !ordinaryBytes(page.bytes) || page.bytes.byteLength === 0 || page.bytes.byteLength > MAX_INPUT))
    return null;
  return {pc, input, limit, pages, options, page:page ?? null};
}
function copyRecord(info) {
  const args = [info.pc, copyBytes(info.input), info.limit, info.pages];
  if (info.options.signature !== 'absent') args.push(info.options.options);
  return {args, page:info.page ? {base:info.page.base, bytes:copyBytes(info.page.bytes)} : null};
}
function recordSize(info) {
  return 64 + info.input.byteLength + (info.page?.bytes.byteLength ?? 0) +
    2 * info.options.signature.length;
}

// Copy only plain data. Never retain a compiler, Wasm instance, live view,
// function, accessor, shared buffer, or cyclic object in a result entry.
function cloneData(value, budget, seen = new Set(), depth = 0) {
  if (depth > 12 || (budget.used += 8) > MAX_ENTRY_BYTES) throw Error('result too large');
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number')
    return value;
  if (typeof value === 'string') {
    if ((budget.used += value.length * 2) > MAX_ENTRY_BYTES) throw Error('result too large');
    return value;
  }
  if (typeof value === 'bigint') {
    const length = String(value).length;
    if ((budget.used += length * 2) > MAX_ENTRY_BYTES) throw Error('result too large');
    return value;
  }
  if (ordinaryBytes(value)) {
    if ((budget.used += value.byteLength) > MAX_ENTRY_BYTES) throw Error('result too large');
    return copyBytes(value);
  }
  if (typeof value !== 'object' || seen.has(value)) throw Error('unsupported result');
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== Array.prototype) throw Error('unsupported result');
  seen.add(value);
  const out = Array.isArray(value) ? [] : {};
  const keys = Reflect.ownKeys(value);
  for (const key of keys) {
    if (Array.isArray(value) && key === 'length') continue;
    if (typeof key !== 'string') throw Error('unsupported result');
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) throw Error('unsupported result');
    if ((budget.used += key.length * 2) > MAX_ENTRY_BYTES) throw Error('result too large');
    Object.defineProperty(out, key, {value:cloneData(d.value, budget, seen, depth + 1),
      enumerable:true, writable:true, configurable:true});
  }
  if (Array.isArray(value)) out.length = value.length;
  seen.delete(value);
  return out;
}

function isCacheableResult(result, info) {
  if (!result || typeof result !== 'object') return false;
  const block = result.block instanceof Uint8Array && result.block.byteLength > 0;
  const cold = result.coldIR instanceof Uint8Array && result.coldIR.byteLength > 0;
  if (block !== cold && result.telemetry && typeof result.telemetry === 'object')
    return info.options.cold ? cold : block;
  // Status 5 is only a page-request hint. It is never a page grant: the
  // dispatcher must still authorize and stage the live second page.
  return !info.options.cold && !info.page && result.needBranchPage !== undefined &&
    info.options.options?.branchPage === true && Reflect.ownKeys(result).length === 1 &&
    typeof result.needBranchPage === 'bigint' && result.needBranchPage >= 0n &&
    result.needBranchPage < (1n << 47n) && (result.needBranchPage & 4095n) === 0n;
}

export function wrapCompiler(compiler, {record = false} = {}) {
  for (const name of ['compile', 'getLastDecodedBytes', 'stageBranchPage', 'clearBranchPage'])
    if (typeof compiler?.[name] !== 'function') throw new TypeError('missing compiler.' + name);
  const trace = [];
  const byPc = new Map();
  const lru = new Map();
  let staged = null, retaining = false, lastDecoded, cacheBytes = 0, traceBytes = 0;
  const counts = {hits:0, coldHits:0, jitHits:0, calls:0, coldCalls:0, jitCalls:0, coldMs:0, jitMs:0};

  function remove(entry) {
    const bucket = byPc.get(entry.info.pc);
    if (!bucket?.delete(entry)) return;
    if (!bucket.size) byPc.delete(entry.info.pc);
    lru.delete(entry);
    cacheBytes -= entry.size;
  }
  function clearCache() { byPc.clear(); lru.clear(); cacheBytes = 0; }
  function find(info) {
    if (!info) return null;
    const bucket = byPc.get(info.pc);
    if (!bucket) return null;
    for (const entry of bucket) {
      const k = entry.info;
      if (k.limit !== info.limit || k.pages !== info.pages ||
          k.options.signature !== info.options.signature ||
          !equalBytes(k.input, info.input) || Boolean(k.page) !== Boolean(info.page) ||
          (k.page && (k.page.base !== info.page.base || !equalBytes(k.page.bytes, info.page.bytes)))) continue;
      return entry;
    }
    return null;
  }
  function touch(entry) { lru.delete(entry); lru.set(entry, true); }
  function remember(info, result, decoded) {
    if (!info || !isCacheableResult(result, info) || !Number.isSafeInteger(decoded) || decoded < 0) return;
    try {
      const existing = find(info);
      if (existing) { touch(existing); return; }
      const budget = {used:0};
      const resultCopy = cloneData(result, budget);
      const size = recordSize(info) + budget.used;
      if (size > MAX_ENTRY_BYTES || size > MAX_CACHE_BYTES) return;
      const saved = copyRecord(info);
      const savedInfo = callInfo(saved.args, saved.page);
      let bucket = byPc.get(info.pc);
      if (bucket && bucket.size >= MAX_PC_VARIANTS) remove(bucket.values().next().value);
      while (lru.size >= MAX_ENTRIES || cacheBytes + size > MAX_CACHE_BYTES)
        remove(lru.keys().next().value);
      bucket = byPc.get(info.pc);
      if (!bucket) byPc.set(info.pc, bucket = new Set());
      const entry = {info:savedInfo, result:resultCopy, decoded, size};
      bucket.add(entry); lru.set(entry, true); cacheBytes += size;
    } catch { /* A result that cannot be copied is never retained. */ }
  }

  const api = {
    compile(...args) {
      // Immutable replay dictionary. A new PC cannot match any prewarmed result.
      const info = (record || (retaining && byPc.has(args[0]))) && (!staged || staged.bytes)
        ? callInfo(args, staged) : null;
      if (retaining && info) {
        const entry = find(info);
        if (entry) {
          try {
            const result = cloneData(entry.result, {used:0});
            touch(entry); counts.hits++;
            if (info.options.cold) counts.coldHits++; else if (result.block) counts.jitHits++;
            lastDecoded = entry.decoded;
            return result;
          } catch { remove(entry); }
        }
      }
      let captured;
      if (record) {
        if (!info) throw new TypeError('cannot record unsupported compiler call');
        const size = recordSize(info);
        if (trace.length >= MAX_CALLS || traceBytes + size > MAX_TRACE_BYTES)
          throw new RangeError('compiler trace capacity exceeded');
        captured = copyRecord(info);
      }
      const cold = info?.options.cold ?? (args[4]?.coldTrial === true);
      counts.calls++;
      if (cold) counts.coldCalls++; else counts.jitCalls++;
      const start = globalThis.performance?.now?.() ?? Date.now();
      let result;
      try { result = compiler.compile(...args); }
      finally {
        const elapsed = Math.max(0, (globalThis.performance?.now?.() ?? Date.now()) - start);
        if (cold) counts.coldMs += elapsed; else counts.jitMs += elapsed;
        lastDecoded = undefined;
      }
      lastDecoded = compiler.getLastDecodedBytes();
      if (captured) {
        if (process.env.CIR_OUTPUT_AUDIT && result.coldIR) {
          if (traceBytes + recordSize(info) + result.coldIR.byteLength > MAX_TRACE_BYTES)
            throw new RangeError('output audit capacity exceeded');
          captured.cir = copyBytes(result.coldIR);
          captured.consumed = lastDecoded;
          traceBytes += captured.cir.byteLength;
        }
        trace.push(captured); traceBytes += recordSize(info);
      }
      return result;
    },
    getLastDecodedBytes() { return lastDecoded ?? compiler.getLastDecodedBytes(); },
    stageBranchPage(base, bytes) {
      // The raw compiler copies at stage time. Keep the same snapshot when
      // recording/caching, even if the caller later mutates its input view.
      let owned = null;
      if (record || retaining) {
        if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_INPUT)
          throw new TypeError('invalid branch page');
        owned = copyBytes(bytes);
      }
      compiler.stageBranchPage(base, owned ?? bytes);
      staged = {base, bytes:owned};
    },
    clearBranchPage() { compiler.clearBranchPage(); staged = null; },
  };

  function replay(records, retain = false) {
    if (!Array.isArray(records) || records.length > MAX_CALLS || typeof retain !== 'boolean')
      throw new TypeError('invalid compiler trace');
    if (staged) throw new Error('cannot replay while a branch page is staged');
    clearCache(); retaining = false;
    let total = 0, replayed = 0;
    try {
      for (const record of records) {
        if (!record || !Array.isArray(record.args) ||
            (record.page !== null && (!record.page || typeof record.page !== 'object')))
          throw new TypeError('invalid compiler trace record');
        const info = callInfo(record.args, record.page);
        if (!info || (total += recordSize(info)) > MAX_TRACE_BYTES)
          throw new TypeError('invalid or oversized compiler trace record');
        const saved = copyRecord(info);
        const savedInfo = callInfo(saved.args, saved.page);
        try {
          if (saved.page) compiler.stageBranchPage(saved.page.base, saved.page.bytes);
          const result = compiler.compile(...saved.args);
          lastDecoded = compiler.getLastDecodedBytes();
          if (retain) remember(savedInfo, result, lastDecoded);
          replayed++;
        } finally { compiler.clearBranchPage(); }
      }
      retaining = retain;
      return {replayed, entries:lru.size, bytes:cacheBytes};
    } catch (error) {
      clearCache(); lastDecoded = undefined;
      throw error;
    }
  }
  function snapshot() {
    return {...counts, entries:lru.size, bytes:cacheBytes};
  }
  function clear() {
    if (staged) api.clearBranchPage();
    clearCache(); retaining = false; lastDecoded = undefined;
    trace.length = 0; traceBytes = 0;
    for (const name of Object.keys(counts)) counts[name] = 0;
  }
  return {api, trace, replay, snapshot, clear};
}
