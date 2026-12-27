// SPDX-License-Identifier: MIT

const MODULE_LIMIT = 2048;
const BYTE_LIMIT = 4 * 1024 * 1024;

function hashBytes(bytes) {
  let hash = 0x811c9dc5;
  hash = Math.imul(hash ^ bytes.length, 0x01000193) >>> 0;
  let i = 0;
  const end = bytes.length - (bytes.length & 3);
  // Mix four input bytes per multiply. This hash is only an index hint;
  // resident bytes are still compared in full before a hit is returned.
  for (; i < end; i += 4) {
    const word = bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24);
    hash = Math.imul(hash ^ word, 0x01000193) >>> 0;
  }
  for (; i < bytes.length; ++i)
    hash = Math.imul(hash ^ bytes[i], 0x01000193) >>> 0;
  return hash;
}

function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let i = 0;
  const end = a.length - (a.length & 3);
  for (; i < end; i += 4) {
    const aWord = a[i] | (a[i + 1] << 8) | (a[i + 2] << 16) | (a[i + 3] << 24);
    const bWord = b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
    if (aWord !== bWord) return false;
  }
  for (; i < a.length; ++i) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function nowMs() {
  const value = globalThis.performance?.now?.();
  return Number.isFinite(value) ? value : Date.now();
}

/**
 * Create one bounded, direct-mapped WebAssembly.Module content cache.
 * Only Module objects and owned byte copies are retained. Instances, imports,
 * slots, and kernel-memory views never enter the cache.
 *
 * Smaller limits are accepted for deterministic tests; the production
 * defaults are capped at 2048 entries and 4 MiB of original Wasm bytes.
 */
export function createModuleReuse({maxModules = MODULE_LIMIT, maxBytes = BYTE_LIMIT} = {}) {
  if (!Number.isInteger(maxModules) || maxModules < 1 || maxModules > MODULE_LIMIT)
    throw new RangeError(`maxModules must be an integer in [1, ${MODULE_LIMIT}]`);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > BYTE_LIMIT)
    throw new RangeError(`maxBytes must be an integer in [1, ${BYTE_LIMIT}]`);

  const entries = new Array(maxModules).fill(null);
  const stats = {
    calls: 0,
    hits: 0,
    misses: 0,
    compileAttempts: 0,
    successfulCompiles: 0,
    compileErrors: 0,
    inputErrors: 0,
    collisions: 0,
    evictions: 0,
    oversizeBypasses: 0,
    copiedBytes: 0,
    hashedBytes: 0,
    compileMs: 0,
  };
  let cachedBytes = 0;
  let cachedModules = 0;
  let accessClock = 0;

  function remove(index) {
    const entry = entries[index];
    if (!entry) return false;
    entries[index] = null;
    cachedBytes -= entry.bytes.length;
    --cachedModules;
    ++stats.evictions;
    return true;
  }

  function removeOldest() {
    let oldestIndex = -1;
    let oldestAccess = Infinity;
    for (let i = 0; i < entries.length; ++i) {
      const entry = entries[i];
      if (entry && entry.lastUsed < oldestAccess) {
        oldestIndex = i;
        oldestAccess = entry.lastUsed;
      }
    }
    if (oldestIndex < 0) throw new Error('module cache accounting underflow');
    remove(oldestIndex);
  }

  function compileOwnedBytes(bytes) {
    ++stats.compileAttempts;
    const started = nowMs();
    try {
      const module = new WebAssembly.Module(bytes);
      ++stats.successfulCompiles;
      stats.compileMs += Math.max(0, nowMs() - started);
      return module;
    } catch (error) {
      ++stats.compileErrors;
      stats.compileMs += Math.max(0, nowMs() - started);
      throw error;
    }
  }

  function compile(bytes) {
    ++stats.calls;
    if (!(bytes instanceof Uint8Array)) {
      ++stats.inputErrors;
      throw new TypeError('compile(bytes) requires a Uint8Array');
    }

    // Own the bytes before hashing, compiling, or retaining them. In
    // particular, do not store a view into an imported kernel memory buffer.
    let owned;
    try {
      owned = new Uint8Array(bytes.byteLength);
      owned.set(bytes);
    } catch (error) {
      ++stats.inputErrors;
      throw error;
    }
    stats.copiedBytes += owned.length;

    if (owned.length > maxBytes) {
      ++stats.misses;
      ++stats.oversizeBypasses;
      return compileOwnedBytes(owned);
    }

    const hash = hashBytes(owned);
    stats.hashedBytes += owned.length;
    const index = hash % maxModules;
    const resident = entries[index];
    if (resident && resident.hash === hash && equalBytes(resident.bytes, owned)) {
      ++stats.hits;
      resident.lastUsed = ++accessClock;
      return resident.module;
    }
    ++stats.misses;
    if (resident) ++stats.collisions;

    // Compile before replacing anything. A malformed input must not evict a
    // previously cached module and, by design, errors are never cached.
    const module = compileOwnedBytes(owned);
    if (resident) remove(index);
    while (cachedModules >= maxModules || cachedBytes + owned.length > maxBytes)
      removeOldest();
    entries[index] = {hash, bytes: owned, module, lastUsed: ++accessClock};
    ++cachedModules;
    cachedBytes += owned.length;
    return module;
  }

  function snapshot() {
    return {
      calls: stats.calls,
      hits: stats.hits,
      misses: stats.misses,
      compileAttempts: stats.compileAttempts,
      successfulCompiles: stats.successfulCompiles,
      compileErrors: stats.compileErrors,
      inputErrors: stats.inputErrors,
      collisions: stats.collisions,
      evictions: stats.evictions,
      oversizeBypasses: stats.oversizeBypasses,
      copiedBytes: stats.copiedBytes,
      hashedBytes: stats.hashedBytes,
      compileMs: Number(stats.compileMs.toFixed(3)),
      cachedModules,
      cachedBytes,
      maxModules,
      maxBytes,
    };
  }

  return {compile, snapshot};
}
