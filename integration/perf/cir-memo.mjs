// SPDX-License-Identifier: MIT
import {Buffer} from 'node:buffer';

const SLOT_COUNT = 4096;
const MAX_STORAGE_BYTES = 8 * 1024 * 1024;
const EXPANDED_SLOT_COUNT = 16 * 1024;
const EXPANDED_MAX_STORAGE_BYTES = 16 * 1024 * 1024;
const MAX_INPUT_BYTES = 4096;
const MAX_CIR_BYTES = 16 * 1024;
const MIN_CIR3_BYTES = 40;
const MAX_U64 = (1n << 64n) - 1n;
const CIR3_MAGIC = [0x43, 0x49, 0x52, 0x33];

function isSharedBuffer(buffer) {
  if (typeof SharedArrayBuffer !== 'undefined' && buffer instanceof SharedArrayBuffer)
    return true;
  try {
    return Object.prototype.toString.call(buffer) === '[object SharedArrayBuffer]';
  } catch {
    return false;
  }
}

function isSharedView(view) {
  return isSharedBuffer(view.buffer);
}

function hasValidViewBounds(view) {
  const offset = view.byteOffset;
  const length = view.byteLength;
  const backingLength = view.buffer?.byteLength;
  return Number.isSafeInteger(offset) && offset >= 0 &&
    Number.isSafeInteger(length) && length >= 0 &&
    Number.isSafeInteger(backingLength) && backingLength >= 0 &&
    offset <= backingLength && length <= backingLength - offset;
}

function copyBytes(view) {
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy;
}

function copyInput(view) {
  // Buffer.from(Uint8Array) copies the view contents, including its bounds.
  return Buffer.from(view);
}

function normalizeKey(pc, bytes, limit, pages) {
  if (typeof pc !== 'bigint' || pc < 0n || pc > MAX_U64) return {error:'pc'};
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 ||
      bytes.byteLength > MAX_INPUT_BYTES) return {error:'input_size'};
  if (!hasValidViewBounds(bytes)) return {error:'input_bounds'};
  if (isSharedView(bytes)) return {error:'shared_input'};
  if (!Number.isSafeInteger(limit) || limit <= 0) return {error:'limit'};
  if (!Number.isSafeInteger(pages) || pages <= 0) return {error:'pages'};
  return {pc, bytes, limit, pages};
}

function validateCir3(cir, pc, inputLength, limit, consumedBytes, decoded) {
  if (!(cir instanceof Uint8Array) || cir.byteLength < MIN_CIR3_BYTES ||
      cir.byteLength > MAX_CIR_BYTES) return 'cir_size';
  if (!hasValidViewBounds(cir)) return 'cir_bounds';
  if (isSharedView(cir)) return 'shared_cir';
  if (!Number.isSafeInteger(consumedBytes) || consumedBytes <= 0 ||
      consumedBytes > inputLength) return 'consumed_bytes';
  if (!Number.isSafeInteger(decoded) || decoded <= 0 || decoded > limit) return 'decoded';
  for (let i = 0; i < CIR3_MAGIC.length; ++i) {
    if (cir[i] !== CIR3_MAGIC[i]) return 'cir_magic';
  }
  const view = new DataView(cir.buffer, cir.byteOffset, cir.byteLength);
  if (view.getUint32(4, true) !== cir.byteLength || view.getBigUint64(8, true) !== pc)
    return 'cir_header';
  return null;
}

function sameKey(entry, pc, bytes, limit, pages) {
  return entry.pc === pc && entry.limit === limit && entry.pages === pages &&
    entry.input.byteLength === bytes.byteLength && Buffer.compare(entry.input, bytes) === 0;
}

function samePending(pending, pc, bytes, limit, pages) {
  return pending && pending.pc === pc && pending.limit === limit && pending.pages === pages &&
    pending.input.byteLength === bytes.byteLength && Buffer.compare(pending.input, bytes) === 0;
}

function copyResult(entry) {
  try {
    return {
      cir: copyBytes(entry.cir),
      consumedBytes: entry.consumedBytes,
      decoded: entry.decoded,
    };
  } catch {
    return null;
  }
}

export function createCirMemo({expanded = false} = {}) {
  const useExpandedLimits = expanded === true;
  const slotCount = useExpandedLimits ? EXPANDED_SLOT_COUNT : SLOT_COUNT;
  const maxStorageBytes = useExpandedLimits ? EXPANDED_MAX_STORAGE_BYTES : MAX_STORAGE_BYTES;
  // One recent compile snapshot per PC. A PC with a different input or budget
  // replaces its prior entry; exact requests are compared by native Buffer code.
  const entries = new Map();
  const metrics = {
    lookups:0,
    hits:0,
    misses:0,
    remembers:0,
    stored:0,
    rejected:0,
    collisions:0,
    replacements:0,
    evictions:0,
    entries:0,
    storageBytes:0,
    rejectionReasons:Object.create(null),
  };
  // A lookup miss captures source bytes before the original compiler call.
  // The capture is consumed by the following remember() or discarded by the
  // next lookup(), preventing compiler-side writes from changing the key.
  let pending = null;

  function reject(reason) {
    metrics.rejected++;
    metrics.rejectionReasons[reason] = (metrics.rejectionReasons[reason] ?? 0) + 1;
    return null;
  }

  function clearEntry(pc, eviction = false) {
    const entry = entries.get(pc);
    if (!entry) return false;
    entries.delete(pc);
    metrics.entries--;
    metrics.storageBytes -= entry.payloadBytes;
    if (eviction) metrics.evictions++;
    return true;
  }

  function evictOldest() {
    const first = entries.keys().next();
    if (first.done) return false;
    clearEntry(first.value, true);
    return true;
  }

  function makeRoom(requiredBytes) {
    while (metrics.entries >= slotCount ||
           metrics.storageBytes + requiredBytes > maxStorageBytes) {
      if (!evictOldest()) return false;
    }
    return true;
  }

  function lookup(pc, bytes, limit, pages) {
    metrics.lookups++;
    pending = null;
    const key = normalizeKey(pc, bytes, limit, pages);
    if (key.error) {
      metrics.misses++;
      reject('lookup_' + key.error);
      return null;
    }

    const entry = entries.get(key.pc);
    if (entry && sameKey(entry, key.pc, key.bytes, key.limit, key.pages)) {
      const result = copyResult(entry);
      if (!result) {
        metrics.misses++;
        return reject('lookup_copy_failed');
      }
      metrics.hits++;
      return result;
    }

    metrics.misses++;
    try {
      pending = {
        pc:key.pc,
        input:copyInput(key.bytes),
        limit:key.limit,
        pages:key.pages,
      };
    } catch {
      reject('lookup_copy_failed');
    }
    return null;
  }

  function remember(pc, bytes, limit, pages, artifact) {
    metrics.remembers++;
    const captured = pending;
    pending = null;
    const key = normalizeKey(pc, bytes, limit, pages);
    if (key.error) return reject(key.error);
    if (!artifact || typeof artifact !== 'object') return reject('artifact');
    const cir = artifact.cir;
    const consumedBytes = artifact.consumedBytes;
    const decoded = artifact.decoded;
    const invalidCir = validateCir3(cir, key.pc, key.bytes.byteLength,
      key.limit, consumedBytes, decoded);
    if (invalidCir) return reject(invalidCir);

    let inputCopy;
    if (captured && !samePending(captured, key.pc, key.bytes, key.limit, key.pages))
      return reject('remember_key_changed');
    if (captured) {
      inputCopy = captured.input;
    } else {
      try {
        inputCopy = copyInput(key.bytes);
      } catch {
        return reject('copy_failed');
      }
    }
    let cirCopy;
    try {
      cirCopy = copyBytes(cir);
    } catch {
      return reject('copy_failed');
    }

    const payloadBytes = inputCopy.byteLength + cirCopy.byteLength;
    if (payloadBytes > maxStorageBytes) return reject('storage_entry_too_large');
    const prior = entries.get(key.pc);
    if (prior) {
      metrics.replacements++;
      clearEntry(key.pc);
    }
    if (!makeRoom(payloadBytes)) return reject('storage_full');

    const entry = {
      pc:key.pc,
      input:inputCopy,
      limit:key.limit,
      pages:key.pages,
      cir:cirCopy,
      consumedBytes,
      decoded,
      payloadBytes,
    };
    entries.set(key.pc, entry);
    metrics.entries++;
    metrics.storageBytes += payloadBytes;
    metrics.stored++;
    return copyResult(entry);
  }

  function snapshot() {
    return {
      slotCount,
      storageLimitBytes:maxStorageBytes,
      storageBytes:metrics.storageBytes,
      maxInputBytes:MAX_INPUT_BYTES,
      maxCirBytes:MAX_CIR_BYTES,
      entries:metrics.entries,
      lookups:metrics.lookups,
      hits:metrics.hits,
      misses:metrics.misses,
      remembers:metrics.remembers,
      stored:metrics.stored,
      rejected:metrics.rejected,
      collisions:metrics.collisions,
      replacements:metrics.replacements,
      evictions:metrics.evictions,
      rejectionReasons:Object.fromEntries(Object.entries(metrics.rejectionReasons).sort()),
    };
  }

  return {lookup, remember, snapshot};
}
