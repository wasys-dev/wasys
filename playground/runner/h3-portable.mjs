// SPDX-License-Identifier: MIT
// Private per-compiler cache. The mask MUST come from the compiler's proof;
// it is not inferred from the CIR or from matching guest bytes. The caller
// authorizes the current snapshot and fixes the compiler configuration/ABI.
const USER_END = 1n << 47n;
const PAGE = 4096;
const HEADER = 40;
const RECORD = 16;
const BUCKET_LIMIT = 16;
const MAX_BODY_FIXUPS = 16;

function bytesView(value) {
  return value instanceof Uint8Array &&
    !(typeof SharedArrayBuffer !== 'undefined' && value.buffer instanceof SharedArrayBuffer);
}
function userPC(pc) {
  return typeof pc === 'bigint' && pc > 0n && pc < USER_END;
}
function u32(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff;
}
function offset(pc) { return Number(pc & 4095n); }
function requestOK(pc, bytes, limit, pages) {
  return userPC(pc) && bytesView(bytes) && bytes.length > 0 &&
    bytes.length <= PAGE - offset(pc) && pc + BigInt(bytes.length) <= USER_END &&
    u32(limit) && limit > 0 && u32(pages);
}
function keyFor(pc, bytes, limit, pages) {
  return offset(pc) + ':' + limit + ':' + pages + ':' + bytes.length;
}
// Even bytes after the last decoded instruction can change where the decoder
// stops. In particular, a page-end short block can grow under the same prefix.
function sameInput(entry, bytes) {
  if (entry.code.length !== bytes.length) return false;
  for (let i = 0; i < entry.code.length; ++i)
    if (entry.code[i] !== bytes[i]) return false;
  return true;
}
function inPage(pc, target) {
  return userPC(target) && (pc >> 12n) === (target >> 12n);
}
function view(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
// Descriptors must come from the compiler's separate expanded proof. Never
// infer a relocation from a numeric constant. Copy them before retaining.
function readFixups(cir, fixups) {
  if (!Array.isArray(fixups) || fixups.length > MAX_BODY_FIXUPS) return null;
  const d = view(cir), owned = [];
  let previous = -1;
  for (const fixup of fixups) {
    if (!fixup || fixup.width !== 8 || !Number.isSafeInteger(fixup.offset)) return null;
    const at = fixup.offset, record = at - 8;
    if (at <= previous || record < HEADER || (record - HEADER) % RECORD !== 0 ||
        at + 8 > cir.length || d.getUint8(record) !== 1 || d.getUint8(record + 1) !== 8 ||
        d.getUint8(record + 5) !== 1 || d.getUint16(record + 6, true) !== 0 ||
        !userPC(d.getBigUint64(at, true))) return null;
    owned.push({offset:at, width:8});
    previous = at;
  }
  return owned;
}
// Accept only the three proof/terminator combinations. Inactive fields must
// be zero, so no old PC can survive in an unrelocated header field.
function readProof(pc, cir, mask, consumed) {
  if (!bytesView(cir) || cir.length < HEADER || (cir.length - HEADER) % RECORD !== 0) return null;
  const d = view(cir);
  if (d.getUint32(0, true) !== 0x33524943 || d.getUint32(4, true) !== cir.length ||
      d.getBigUint64(8, true) !== pc || d.getUint32(36, true) !== (cir.length - HEADER) / RECORD ||
      d.getUint32(36, true) > 128 || d.getUint16(34, true) < 1 ||
      d.getUint16(34, true) > 64) return null;
  const fall = d.getBigUint64(16, true), taken = d.getBigUint64(24, true);
  const term = d.getUint8(32), cond = d.getUint8(33);
  if (mask === 1 && term === 4 && cond === 0 && fall === 0n && taken === 0n)
    return {fall, taken};
  if (mask === 5 && term === 1 && cond === 0 && fall === 0n && inPage(pc, taken))
    return {fall, taken};
  if (mask === 7 && term === 2 && cond < 16 && inPage(pc, fall) && inPage(pc, taken))
    return {fall, taken};
  // CALL proof covers both the direct target and the exact pushed return.
  // The return must be the end of this authorized, single-page decode.
  if (mask === 7 && term === 3 && cond === 0 && fall === pc + BigInt(consumed) &&
      inPage(pc, fall) && inPage(pc, taken)) return {fall, taken};
  return null;
}

export function createPortableCir({maxBytes = 8 * 1024 * 1024, maxEntries = 4096} = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 ||
      !Number.isSafeInteger(maxEntries) || maxEntries < 0) throw new RangeError('Invalid portable CIR budget');
  const buckets = new Map(), lru = new Map();
  let bytesHeld = 0;
  const counts = {lookups: 0, hits: 0, samePC: 0, diffPC: 0, misses: 0,
    remembers: 0, recorded: 0, rejected: 0, evictions: 0, bucketEvictions: 0, clears: 0};

  function remove(entry) {
    if (!lru.delete(entry)) return;
    bytesHeld -= entry.size;
    const bucket = buckets.get(entry.key);
    const i = bucket.indexOf(entry);
    if (i !== -1) bucket.splice(i, 1);
    if (!bucket.length) buckets.delete(entry.key);
  }
  function touch(entry, bucket) {
    lru.delete(entry);
    lru.set(entry, true);
    const i = bucket.indexOf(entry);
    if (i !== bucket.length - 1) {
      bucket.splice(i, 1);
      bucket.push(entry);
    }
  }

  function remember(pc, bytes, limit, pages, cir, consumed, mask, fixups = []) {
    ++counts.remembers;
    const reject = () => { ++counts.rejected; return false; };
    if (!requestOK(pc, bytes, limit, pages) || !Number.isSafeInteger(consumed) ||
        consumed < 1 || consumed > bytes.length || !bytesView(cir) ||
        maxEntries === 0 || bytes.length + cir.length > maxBytes) return reject();
    const proof = readProof(pc, cir, mask, consumed);
    if (!proof || view(cir).getUint16(34, true) > limit) return reject();
    const bodyFixups = readFixups(cir, fixups);
    if (!bodyFixups) return reject();
    const key = keyFor(pc, bytes, limit, pages);
    let bucket = buckets.get(key);
    // Replace only an exact duplicate. Distinct code versions at the same PC
    // remain independent and can never match without comparing their bytes.
    if (bucket) {
      for (const entry of bucket) {
        if (entry.pc === pc && entry.consumed === consumed && sameInput(entry, bytes)) {
          remove(entry);
          break;
        }
      }
    }
    const size = bytes.length + cir.length;
    while (lru.size >= maxEntries || bytesHeld + size > maxBytes) {
      remove(lru.keys().next().value);
      ++counts.evictions;
    }
    bucket = buckets.get(key);
    if (bucket && bucket.length >= BUCKET_LIMIT) {
      remove(bucket[0]);
      ++counts.evictions;
      ++counts.bucketEvictions;
      bucket = buckets.get(key);
    }
    if (!bucket) { bucket = []; buckets.set(key, bucket); }
    // Copy even Buffer and subarray inputs. Neither caller-owned view is retained.
    const entry = {key, pc, consumed, mask, fixups:bodyFixups, ...proof, size,
      code: new Uint8Array(bytes), cir: new Uint8Array(cir)};
    bucket.push(entry);
    lru.set(entry, true);
    bytesHeld += size;
    ++counts.recorded;
    return true;
  }

  function lookup(pc, bytes, limit, pages) {
    ++counts.lookups;
    if (requestOK(pc, bytes, limit, pages)) {
      const bucket = buckets.get(keyFor(pc, bytes, limit, pages));
      if (bucket) {
        for (let i = bucket.length - 1; i >= 0; --i) {
          const entry = bucket[i];
          if (!sameInput(entry, bytes)) continue;
          const delta = pc - entry.pc;
          const fall = entry.mask === 7 ? entry.fall + delta : 0n;
          const taken = entry.mask & 4 ? entry.taken + delta : 0n;
          if ((entry.mask === 7 && !inPage(pc, fall)) ||
              ((entry.mask & 4) && !inPage(pc, taken))) continue;
          // Every result is fresh: caller writes must not alter retained CIR.
          const cir = new Uint8Array(entry.cir);
          const d = view(cir);
          d.setBigUint64(8, pc, true);
          if (entry.mask & 2) d.setBigUint64(16, fall, true);
          if (entry.mask & 4) d.setBigUint64(24, taken, true);
          let valid = true;
          for (const fixup of entry.fixups) {
            const value = d.getBigUint64(fixup.offset, true) + delta;
            if (!userPC(value)) { valid = false; break; }
            d.setBigUint64(fixup.offset, value, true);
          }
          if (!valid) continue;
          touch(entry, bucket);
          ++counts.hits;
          if (pc === entry.pc) ++counts.samePC; else ++counts.diffPC;
          return {cir, consumed: entry.consumed, sourcePC: entry.pc, mask: entry.mask,
            fixups: entry.fixups.map(f => ({...f}))};
        }
      }
    }
    ++counts.misses;
    return null;
  }

  function clear() {
    buckets.clear();
    lru.clear();
    bytesHeld = 0;
    ++counts.clears;
  }
  function snapshot() {
    return {...counts, entries: lru.size, bytes: bytesHeld, retainedBytes: bytesHeld};
  }
  return {remember, lookup, clear, snapshot};
}
