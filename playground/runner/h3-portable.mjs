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
const LITTLE_ENDIAN = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;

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
// The user limit is page aligned, so the page bound also proves
// pc + bytes.length <= USER_END without a BigInt conversion on every hit.
function requestOffset(pc, bytes, limit, pages) {
  if (!userPC(pc) || !bytesView(bytes) || !bytes.length ||
      !u32(limit) || limit === 0 || !u32(pages)) return -1;
  const off = Number(pc & 4095n);
  return bytes.length <= PAGE - off ? off : -1;
}
// Numeric hashes are hints only. The full request and every byte are checked
// after a bucket hit, including the tail beyond the decoded instructions.
function prefixWord(bytes, i) {
  return (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) |
          (bytes[i + 3] << 24)) >>> 0;
}
function shapeKey(off, len, limit, pages) {
  let h = Math.imul(off ^ 0x9e3779b9, 0x85ebca6b);
  h = Math.imul(h ^ limit, 0xc2b2ae35);
  h = Math.imul(h ^ pages, 0x27d4eb2d);
  h = Math.imul(h ^ len, 0x165667b1);
  return (h ^ (h >>> 16)) >>> 0;
}
function bucketKey(shape, bytes) {
  let h = Math.imul(shape ^ prefixWord(bytes, 0), 0x85ebca6b);
  h = Math.imul(h ^ prefixWord(bytes, 4), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}
function nativeWord(bytes, i) {
  return LITTLE_ENDIAN ? prefixWord(bytes, i) :
    ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
}
// storage starts at an aligned offset; the caller's view need not. Only read
// complete words within that view, then compare its remaining bytes.
function sameInput(entry, bytes) {
  if (entry.codeLen !== bytes.length) return false;
  const words = entry.words;
  let i = 0;
  for (let w = 0; w < words.length; ++w, i += 4)
    if (words[w] !== nativeWord(bytes, i)) return false;
  for (; i < bytes.length; ++i)
    if (entry.storage[i] !== bytes[i]) return false;
  return true;
}
function sameRequest(entry, off, bytes, limit, pages) {
  return entry.off === off && entry.limit === limit && entry.pages === pages &&
    sameInput(entry, bytes);
}
function inPage(pc, target) {
  return userPC(target) && (pc >> 12n) === (target >> 12n);
}
function view(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
// Descriptors must come from the compiler's separate expanded proof. Never
// infer a relocation from a numeric constant. Store only owned offsets.
function readFixups(cir, fixups) {
  if (!Array.isArray(fixups) || fixups.length > MAX_BODY_FIXUPS) return null;
  const d = view(cir), offsets = new Uint16Array(fixups.length);
  let previous = -1;
  for (let i = 0; i < fixups.length; ++i) {
    const fixup = fixups[i];
    if (!fixup || fixup.width !== 8 || !Number.isSafeInteger(fixup.offset)) return null;
    const at = fixup.offset, record = at - 8;
    if (at <= previous || record < HEADER || (record - HEADER) % RECORD !== 0 ||
        at + 8 > cir.length || d.getUint8(record) !== 1 || d.getUint8(record + 1) !== 8 ||
        d.getUint8(record + 5) !== 1 || d.getUint16(record + 6, true) !== 0 ||
        !userPC(d.getBigUint64(at, true))) return null;
    offsets[i] = at;
    previous = at;
  }
  return offsets;
}
// Accept only the three proof/terminator combinations. Inactive fields must
// be zero, so no old PC can survive in an unrelocated header field.
// Only the source bytes are read now. A direct rel32 target is an address,
// not authority to read the next page. The normal Linux fetch/chain guard
// must still validate its mapping when control is transferred there.
function branchAddress(pc, target, allowRel32) {
  if (!allowRel32) return inPage(pc, target);
  return userPC(target) && target >= pc - 0x80000000n && target <= pc + 0x7fffffffn + 256n;
}
function readProof(pc, cir, mask, consumed, allowRel32) {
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
  if (mask === 5 && term === 1 && cond === 0 && fall === 0n && branchAddress(pc, taken, allowRel32))
    return {fall, taken};
  if (mask === 7 && term === 2 && cond < 16 && branchAddress(pc, fall, allowRel32) && branchAddress(pc, taken, allowRel32))
    return {fall, taken};
  // CALL proof covers both the direct target and the exact pushed return.
  // The return must be the end of this authorized, single-page decode.
  if (mask === 7 && term === 3 && cond === 0 && fall === pc + BigInt(consumed) &&
      branchAddress(pc, fall, allowRel32) && branchAddress(pc, taken, allowRel32)) return {fall, taken};
  return null;
}

export function createPortableCir({maxBytes = 8 * 1024 * 1024, maxEntries = 4096, allowRel32 = false} = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 ||
      !Number.isSafeInteger(maxEntries) || maxEntries < 0) throw new RangeError('Invalid portable CIR budget');
  const buckets = new Map(), shapes = new Map(), lru = new Map();
  let bytesHeld = 0, storageHeld = 0, newest = null, frozen = false;
  const counts = {lookups: 0, hits: 0, samePC: 0, diffPC: 0, misses: 0,
    remembers: 0, recorded: 0, rejected: 0, evictions: 0, bucketEvictions: 0, clears: 0,
    freezes: 0, frozenRejects: 0, farRecorded: 0, farHits: 0, noMask: 0, badHeader: 0, badRequest: 0, badBody: 0};

  // The prefix index speeds lookup. Shape groups retain the original
  // per-(offset, limit, pages, length) bucket cap and recency policy.
  function shapeGroup(shape, off, len, limit, pages) {
    const groups = shapes.get(shape);
    if (groups) for (const g of groups)
      if (g.off === off && g.len === len && g.limit === limit && g.pages === pages) return g;
    return null;
  }
  function remove(entry) {
    if (!lru.delete(entry)) return;
    bytesHeld -= entry.size;
    storageHeld -= entry.storage.length;
    if (newest === entry) newest = null;
    const bucket = buckets.get(entry.key);
    const i = bucket.indexOf(entry);
    if (i !== -1) bucket.splice(i, 1);
    if (!bucket.length) buckets.delete(entry.key);
    const group = entry.group, j = group.entries.indexOf(entry);
    if (j !== -1) group.entries.splice(j, 1);
    if (!group.entries.length) {
      const groups = shapes.get(entry.shape), k = groups.indexOf(group);
      if (k !== -1) groups.splice(k, 1);
      if (!groups.length) shapes.delete(entry.shape);
    }
  }
  function touch(entry, bucket) {
    // The verify phase is read only. Avoid both Map mutations and bucket
    // rotations, including on alternating hits. Consecutive hits are cheap
    // even before freezing.
    if (frozen || newest === entry) return;
    lru.delete(entry);
    lru.set(entry, true);
    newest = entry;
    const i = bucket.indexOf(entry);
    if (i !== bucket.length - 1) {
      bucket.splice(i, 1);
      bucket.push(entry);
    }
    const group = entry.group.entries, j = group.indexOf(entry);
    if (j !== group.length - 1) {
      group.splice(j, 1);
      group.push(entry);
    }
  }
  function remember(pc, bytes, limit, pages, cir, consumed, mask, fixups = []) {
    ++counts.remembers;
    const reject = () => { ++counts.rejected; return false; };
    if (frozen) { ++counts.frozenRejects; return reject(); }
    const off = requestOffset(pc, bytes, limit, pages);
    if (off < 0 || !Number.isSafeInteger(consumed) || consumed < 1 ||
        consumed > bytes.length || !bytesView(cir) || maxEntries === 0 ||
        bytes.length + cir.length > maxBytes) { ++counts.badRequest; return reject(); }
    if (!mask) { ++counts.noMask; return reject(); }
    const proof = readProof(pc, cir, mask, consumed, allowRel32);
    if (!proof || view(cir).getUint16(34, true) > limit) { ++counts.badHeader; return reject(); }
    const offsets = readFixups(cir, fixups);
    if (!offsets) { ++counts.badBody; return reject(); }
    const shape = shapeKey(off, bytes.length, limit, pages), key = bucketKey(shape, bytes);
    let bucket = buckets.get(key);
    // Preserve independent versions and ASLR source PCs. Hash collisions
    // never replace a record without a complete request and byte comparison.
    if (bucket) {
      for (const entry of bucket) {
        if (entry.pc === pc && entry.consumed === consumed &&
            sameRequest(entry, off, bytes, limit, pages)) {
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
    let group = shapeGroup(shape, off, bytes.length, limit, pages);
    if (group && group.entries.length >= BUCKET_LIMIT) {
      remove(group.entries[0]);
      ++counts.evictions;
      ++counts.bucketEvictions;
      group = shapeGroup(shape, off, bytes.length, limit, pages);
    }
    if (!group) {
      group = {off, len:bytes.length, limit, pages, entries:[]};
      let groups = shapes.get(shape);
      if (!groups) { groups = []; shapes.set(shape, groups); }
      groups.push(group);
    }
    bucket = buckets.get(key);
    if (!bucket) { bucket = []; buckets.set(key, bucket); }
    // One owned allocation: code, CIR, then packed little-endian u16
    // fixup offsets. CIR and offsets may be unaligned; use DataView / bytes.
    const storage = new Uint8Array(size + 2 * offsets.length);
    storage.set(bytes, 0);
    storage.set(cir, bytes.length);
    for (let i = 0; i < offsets.length; ++i) {
      storage[size + 2*i] = offsets[i] & 255;
      storage[size + 2*i + 1] = offsets[i] >>> 8;
    }
    const entry = {key, shape, group, pc, off, limit, pages, consumed, mask, ...proof, size,
      codeLen:bytes.length, cirLen:cir.length, fixupCount:offsets.length, storage,
      words:new Uint32Array(storage.buffer, 0, Math.floor(bytes.length / 4))};
    bucket.push(entry);
    group.entries.push(entry);
    lru.set(entry, true);
    newest = entry;
    bytesHeld += size;
    storageHeld += storage.length;
    if (allowRel32 && ((mask & 4 && !inPage(pc, proof.taken)) ||
        (mask & 2 && !inPage(pc, proof.fall)))) ++counts.farRecorded;
    ++counts.recorded;
    return true;
  }
  function lookup(pc, bytes, limit, pages) {
    ++counts.lookups;
    const off = requestOffset(pc, bytes, limit, pages);
    if (off >= 0) {
      const shape = shapeKey(off, bytes.length, limit, pages);
      const bucket = buckets.get(bucketKey(shape, bytes));
      if (bucket) {
        for (let i = bucket.length - 1; i >= 0; --i) {
          const entry = bucket[i];
          if (!sameRequest(entry, off, bytes, limit, pages)) continue;
          const moved = pc !== entry.pc;
          const delta = moved ? pc - entry.pc : 0n;
          const fall = moved && entry.mask === 7 ? entry.fall + delta : entry.fall;
          const taken = moved && (entry.mask & 4) ? entry.taken + delta : entry.taken;
          if (moved && ((entry.mask === 7 && !branchAddress(pc, fall, allowRel32)) ||
              ((entry.mask & 4) && !branchAddress(pc, taken, allowRel32)))) continue;
          // Return fresh CIR and descriptors even when frozen. Same-PC hits
          // need no BigInt arithmetic or writes to the CIR header/body.
          const cir = entry.storage.slice(entry.codeLen, entry.codeLen + entry.cirLen);
          const d = moved ? view(cir) : null;
          if (moved) {
            d.setBigUint64(8, pc, true);
            if (entry.mask & 2) d.setBigUint64(16, fall, true);
            if (entry.mask & 4) d.setBigUint64(24, taken, true);
          }
          const fixups = new Array(entry.fixupCount);
          let valid = true;
          for (let j = 0; j < entry.fixupCount; ++j) {
            const at = entry.size + 2*j;
            const offset = entry.storage[at] | (entry.storage[at + 1] << 8);
            if (moved) {
              const value = d.getBigUint64(offset, true) + delta;
              if (!userPC(value)) { valid = false; break; }
              d.setBigUint64(offset, value, true);
            }
            fixups[j] = {offset, width:8};
          }
          if (!valid) continue;
          touch(entry, bucket);
          if (allowRel32 && ((entry.mask & 4 && !inPage(pc, taken)) ||
              (entry.mask & 2 && !inPage(pc, fall)))) ++counts.farHits;
          ++counts.hits;
          if (moved) ++counts.diffPC; else ++counts.samePC;
          return {cir, consumed:entry.consumed, sourcePC:entry.pc, mask:entry.mask, fixups};
        }
      }
    }
    ++counts.misses;
    return null;
  }
  function freeze() {
    if (!frozen) { frozen = true; ++counts.freezes; }
  }
  function clear() {
    buckets.clear();
    shapes.clear();
    lru.clear();
    bytesHeld = 0;
    storageHeld = 0;
    newest = null;
    frozen = false;
    ++counts.clears;
  }
  function snapshot() {
    // bytes keeps the original code+CIR budget; storageBytes also includes
    // packed fixup offsets. Object/Map overhead is bounded by entry count.
    return {...counts, entries:lru.size, bytes:bytesHeld, retainedBytes:bytesHeld,
      storageBytes:storageHeld, frozen};
  }
  return {remember, lookup, freeze, clear, snapshot};
}
