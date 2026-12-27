// SPDX-License-Identifier: MIT

const SLOT_COUNT = 4096;
const SLOT_MASK = SLOT_COUNT - 1;
const MAX_STORAGE_BYTES = 8 * 1024 * 1024;
const MAX_INPUT_BYTES = 4096;
const MAX_CIR_BYTES = 16 * 1024;
const MIN_CIR3_BYTES = 40;
const MAX_U64 = (1n << 64n) - 1n;
const CIR3_MAGIC = [0x43, 0x49, 0x52, 0x33];

function isSharedView(view) {
  return typeof SharedArrayBuffer !== 'undefined' && view.buffer instanceof SharedArrayBuffer;
}

function copyBytes(view) {
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy;
}

function normalizeKey(pc, bytes, limit, pages) {
  if (typeof pc !== 'bigint' || pc < 0n || pc > MAX_U64) return {error:'pc'};
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 ||
      bytes.byteLength > MAX_INPUT_BYTES) return {error:'input_size'};
  if (isSharedView(bytes)) return {error:'shared_input'};
  if (!Number.isSafeInteger(limit) || limit <= 0) return {error:'limit'};
  if (!Number.isSafeInteger(pages) || pages <= 0) return {error:'pages'};
  return {pc, bytes, limit, pages};
}

function validateCir3(cir, pc, inputLength, limit, consumedBytes, decoded) {
  if (!(cir instanceof Uint8Array) || cir.byteLength < MIN_CIR3_BYTES ||
      cir.byteLength > MAX_CIR_BYTES) return 'cir_size';
  if (isSharedView(cir)) return 'shared_cir';
  if (!Number.isSafeInteger(consumedBytes) || consumedBytes <= 0 ||
      consumedBytes > inputLength) return 'consumed_bytes';
  if (!Number.isSafeInteger(decoded) || decoded <= 0 || decoded > limit) return 'decoded';
  for (let i = 0; i < CIR3_MAGIC.length; ++i) {
    if (cir[i] !== CIR3_MAGIC[i]) return 'cir_magic';
  }
  const view = new DataView(cir.buffer, cir.byteOffset, cir.byteLength);
  if (view.getUint32(4, true) !== cir.byteLength || view.getBigUint64(8, true) !== pc) {
    return 'cir_header';
  }
  return null;
}

function hashByte(hash, value) {
  return Math.imul((hash ^ value) >>> 0, 0x01000193) >>> 0;
}

function hashU64(hash, value) {
  let remaining = value;
  for (let i = 0; i < 8; ++i) {
    hash = hashByte(hash, Number(remaining & 0xffn));
    remaining >>= 8n;
  }
  return hash;
}

function keySlot(pc, bytes, limit, pages) {
  let hash = 0x811c9dc5;
  hash = hashU64(hash, pc);
  hash = hashU64(hash, BigInt(limit));
  hash = hashU64(hash, BigInt(pages));
  hash = hashByte(hash, bytes.byteLength & 0xff);
  hash = hashByte(hash, (bytes.byteLength >>> 8) & 0xff);
  hash = hashByte(hash, (bytes.byteLength >>> 16) & 0xff);
  hash = hashByte(hash, (bytes.byteLength >>> 24) & 0xff);
  for (let i = 0; i < bytes.byteLength; ++i) hash = hashByte(hash, bytes[i]);
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d) >>> 0;
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x846ca68b) >>> 0;
  hash ^= hash >>> 16;
  return hash & SLOT_MASK;
}

function sameKey(entry, pc, bytes, limit, pages) {
  if (entry.pc !== pc || entry.limit !== limit || entry.pages !== pages ||
      entry.input.byteLength !== bytes.byteLength) return false;
  for (let i = 0; i < bytes.byteLength; ++i) {
    if (entry.input[i] !== bytes[i]) return false;
  }
  return true;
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

export function createCirMemo() {
  const slots = new Array(SLOT_COUNT).fill(null);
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
  let evictionCursor = 0;

  function reject(reason) {
    metrics.rejected++;
    metrics.rejectionReasons[reason] = (metrics.rejectionReasons[reason] ?? 0) + 1;
    return null;
  }

  function clearSlot(index, eviction = false) {
    const entry = slots[index];
    if (!entry) return false;
    slots[index] = null;
    metrics.entries--;
    metrics.storageBytes -= entry.payloadBytes;
    if (eviction) metrics.evictions++;
    return true;
  }

  function makeRoom(requiredBytes) {
    while (metrics.storageBytes + requiredBytes > MAX_STORAGE_BYTES) {
      let victim = -1;
      for (let checked = 0; checked < SLOT_COUNT; ++checked) {
        const index = evictionCursor;
        evictionCursor = (evictionCursor + 1) & SLOT_MASK;
        if (slots[index]) {
          victim = index;
          break;
        }
      }
      if (victim < 0) return false;
      clearSlot(victim, true);
    }
    return true;
  }

  function lookup(pc, bytes, limit, pages) {
    metrics.lookups++;
    const key = normalizeKey(pc, bytes, limit, pages);
    if (key.error) {
      metrics.misses++;
      reject('lookup_' + key.error);
      return null;
    }
    const index = keySlot(key.pc, key.bytes, key.limit, key.pages);
    const entry = slots[index];
    if (!entry || !sameKey(entry, key.pc, key.bytes, key.limit, key.pages)) {
      metrics.misses++;
      if (entry) metrics.collisions++;
      return null;
    }
    const result = copyResult(entry);
    if (!result) {
      metrics.misses++;
      return reject('lookup_copy_failed');
    }
    metrics.hits++;
    return result;
  }

  function remember(pc, bytes, limit, pages, artifact) {
    metrics.remembers++;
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
    let cirCopy;
    try {
      inputCopy = copyBytes(key.bytes);
      cirCopy = copyBytes(cir);
    } catch {
      return reject('copy_failed');
    }

    const payloadBytes = inputCopy.byteLength + cirCopy.byteLength;
    if (payloadBytes > MAX_STORAGE_BYTES) return reject('storage_entry_too_large');
    const index = keySlot(key.pc, inputCopy, key.limit, key.pages);
    const prior = slots[index];
    if (prior) {
      if (!sameKey(prior, key.pc, inputCopy, key.limit, key.pages)) metrics.collisions++;
      metrics.replacements++;
      clearSlot(index);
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
    slots[index] = entry;
    metrics.entries++;
    metrics.storageBytes += payloadBytes;
    metrics.stored++;
    return copyResult(entry);
  }

  function snapshot() {
    return {
      slotCount:SLOT_COUNT,
      storageLimitBytes:MAX_STORAGE_BYTES,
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
