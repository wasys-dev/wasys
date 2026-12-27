// SPDX-License-Identifier: MIT
// Per-compiler-instance hints for deterministic coldDeclined outcomes only.
// A hit is a request to use the ordinary JIT path; it carries no code or auth.

const MAX_STORAGE_BYTES = 2 * 1024 * 1024;
const MAX_INPUT_BYTES = 4096;
const SLOT_COUNT = 500;
const SLOT_BYTES = SLOT_COUNT * MAX_INPUT_BYTES;
const METADATA_BYTES = SLOT_COUNT * (8 + 4 + 4 + 4 + 1);
const ALLOCATED_BYTES = SLOT_BYTES + METADATA_BYTES;
const MAX_U64 = (1n << 64n) - 1n;

function normalizePc(pc) {
  return typeof pc === 'bigint' && pc >= 0n && pc <= MAX_U64 ? pc : null;
}

function normalizeU32(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff
    ? value : null;
}

function normalizeInput(bytes) {
  if (!(bytes instanceof Uint8Array)) return {error:'input_type'};
  const buffer = bytes.buffer;
  const tag = Object.prototype.toString.call(buffer);
  if (tag === '[object SharedArrayBuffer]') return {error:'shared_input'};
  if (tag !== '[object ArrayBuffer]') return {error:'input_buffer'};
  const offset = bytes.byteOffset;
  const length = bytes.byteLength;
  const backingLength = buffer.byteLength;
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
      !Number.isSafeInteger(backingLength) || offset < 0 || length < 1 ||
      length > MAX_INPUT_BYTES || offset > backingLength ||
      length > backingLength - offset) return {error:'input_size_or_bounds'};
  return {bytes, length};
}

// The PC selects a bucket, never a hit. Compare the full snapshot only
// after cheap exact PC, limit, page count and byte-length checks.
function hashKey(pc) {
  const n = Number(BigInt.asUintN(32, pc ^ (pc >> 32n)));
  return Math.imul(n ^ (n >>> 16), 0x7feb352d) >>> 0;
}

function sameBytes(arena, slotOffset, bytes) {
  for (let i = 0; i < bytes.byteLength; ++i) {
    if (arena[slotOffset + i] !== bytes[i]) return false;
  }
  return true;
}

export function createDeclineMemo() {
  // A fixed direct-mapped table bounds both entry count and copied key bytes.
  // The 4-KiB key slab is allocated only when the first decline is remembered.
  const pcs = new BigUint64Array(SLOT_COUNT);
  const limits = new Uint32Array(SLOT_COUNT);
  const pagesBySlot = new Uint32Array(SLOT_COUNT);
  const lengths = new Uint32Array(SLOT_COUNT);
  const valid = new Uint8Array(SLOT_COUNT);
  let arena = null;

  const metrics = {
    hits:0,
    misses:0,
    entries:0,
    bytes:0,
    remembers:0,
    replacements:0,
    rejected:0,
    rejectionReasons:Object.create(null),
  };

  function reject(reason) {
    metrics.rejected++;
    metrics.rejectionReasons[reason] = (metrics.rejectionReasons[reason] ?? 0) + 1;
    return false;
  }

  function normalize(pc, bytes, limit, pages) {
    const keyPc = normalizePc(pc);
    if (keyPc === null) return {error:'pc'};
    const keyInput = normalizeInput(bytes);
    if (keyInput.error) return keyInput;
    const keyLimit = normalizeU32(limit);
    if (keyLimit === null || keyLimit === 0) return {error:'limit'};
    const keyPages = normalizeU32(pages);
    if (keyPages === null || keyPages === 0) return {error:'pages'};
    return {pc:keyPc, bytes:keyInput.bytes, limit:keyLimit, pages:keyPages};
  }

  function slotFor(key) {
    return hashKey(key.pc) % SLOT_COUNT;
  }

  function slotMatches(slot, key) {
    if (!valid[slot] || pcs[slot] !== key.pc || limits[slot] !== key.limit ||
        pagesBySlot[slot] !== key.pages || lengths[slot] !== key.bytes.byteLength) {
      return false;
    }
    const offset = slot * MAX_INPUT_BYTES;
    return sameBytes(arena, offset, key.bytes);
  }

  function lookup(pc, bytes, limit, pages) {
    const key = normalize(pc, bytes, limit, pages);
    if (key.error) {
      metrics.misses++;
      reject('lookup_' + key.error);
      return false;
    }
    const slot = slotFor(key);
    if (slotMatches(slot, key)) {
      metrics.hits++;
      return true;
    }
    metrics.misses++;
    return false;
  }

  function remember(pc, bytes, limit, pages) {
    metrics.remembers++;
    const key = normalize(pc, bytes, limit, pages);
    if (key.error) return reject(key.error);

    const slot = slotFor(key);
    if (slotMatches(slot, key)) return true;
    if (!arena) {
      try {
        arena = new Uint8Array(SLOT_BYTES);
      } catch {
        return reject('allocation');
      }
    }

    const priorLength = valid[slot] ? lengths[slot] : 0;
    if (valid[slot]) {
      metrics.replacements++;
      metrics.bytes -= priorLength;
    } else {
      metrics.entries++;
    }

    const offset = slot * MAX_INPUT_BYTES;
    arena.set(key.bytes, offset);
    if (priorLength > key.bytes.byteLength) {
      arena.fill(0, offset + key.bytes.byteLength, offset + priorLength);
    }
    pcs[slot] = key.pc;
    limits[slot] = key.limit;
    pagesBySlot[slot] = key.pages;
    lengths[slot] = key.bytes.byteLength;
    valid[slot] = 1;
    metrics.bytes += key.bytes.byteLength;
    return true;
  }

  function snapshot() {
    return {
      hits:metrics.hits,
      misses:metrics.misses,
      entries:metrics.entries,
      bytes:metrics.bytes,
      slotCount:SLOT_COUNT,
      maxInputBytes:MAX_INPUT_BYTES,
      capacityBytes:MAX_STORAGE_BYTES,
      allocatedBytes:arena ? ALLOCATED_BYTES : METADATA_BYTES,
      remembers:metrics.remembers,
      replacements:metrics.replacements,
      rejected:metrics.rejected,
      rejectionReasons:Object.fromEntries(Object.entries(metrics.rejectionReasons).sort()),
    };
  }

  return {lookup, remember, snapshot};
}
