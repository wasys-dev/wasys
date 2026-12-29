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
const MAX_PAGE_PROBES = 8;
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
function shortWord(bytes, i) {
  let word = 0;
  for (let j = 0; j < 4 && i + j < bytes.length; ++j) word |= bytes[i + j] << (8*j);
  return word >>> 0;
}
function bucketKey(shape, bytes) {
  const a = bytes.length >= 4 ? prefixWord(bytes, 0) : shortWord(bytes, 0);
  const b = bytes.length >= 8 ? prefixWord(bytes, 4) : shortWord(bytes, 4);
  let h = Math.imul(shape ^ a, 0x85ebca6b);
  h = Math.imul(h ^ b, 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}
function nativeWord(bytes, i) {
  return LITTLE_ENDIAN ? prefixWord(bytes, i) :
    ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
}
// Page buffers contain only bytes copied from observed input windows. The
// window must be fully filled before an entry can refer to it.
function samePageInput(page, off, bytes) {
  const data = page.data, words = page.words;
  let i = 0;
  if ((off & 3) === 0) {
    for (let w = off >>> 2; i + 4 <= bytes.length; ++w, i += 4)
      if (words[w] !== nativeWord(bytes, i)) return false;
  } else {
    for (; i + 4 <= bytes.length; i += 4)
      if (nativeWord(data, off + i) !== nativeWord(bytes, i)) return false;
  }
  for (; i < bytes.length; ++i) if (data[off + i] !== bytes[i]) return false;
  return true;
}
// storage starts at an aligned offset; the caller's view need not. Only read
// complete words within that view, then compare its remaining bytes.
function sameInput(entry, bytes) {
  if (entry.codeLen !== bytes.length) return false;
  if (entry.page) return samePageInput(entry.page, entry.off, bytes);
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
// Only called with a proven, positive user PC. Write directly into the fresh
// result instead of allocating a DataView for each relocated hit.
function writeUserPC(bytes, at, value) {
  const lo = Number(value & 0xffffffffn), hi = Number(value >> 32n);
  bytes[at] = lo; bytes[at + 1] = lo >>> 8;
  bytes[at + 2] = lo >>> 16; bytes[at + 3] = lo >>> 24;
  bytes[at + 4] = hi; bytes[at + 5] = hi >>> 8;
  bytes[at + 6] = hi >>> 16; bytes[at + 7] = hi >>> 24;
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
// Accept only proven terminators. Inactive fields must
// be zero, so no old PC can survive in an unrelocated header field.
// Only the source bytes are read now. A direct rel32 target is an address,
// not authority to read the next page. The normal Linux fetch/chain guard
// must still validate its mapping when control is transferred there.
function branchAddress(pc, target, allowRel32) {
  if (!allowRel32) return inPage(pc, target);
  return userPC(target) && target >= pc - 0x80000000n && target <= pc + 0x7fffffffn + 256n;
}
function readProof(pc, cir, mask, consumed, allowRel32, dynamicExit) {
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
  // The Pre-RA exporter captures a full-width target in a temporary slot.
  // CIR3's indirect terminator carries no literal endpoint: the executor
  // reads the live slot and checks its canonicality before committing state.
  if (dynamicExit && mask === 1 && term === 5 && cond >= 16 && cond < 64 &&
      fall === 0n && taken === 0n)
    return {fall, taken, dynamicSlot:cond};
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

// Conservatively check the scalar subset used by the Pre-RA indirect exit
// path. This is an admission check, not execution authorization: the current
// kernel still validates and stages the entire draft on every hit. Reject
// unfamiliar records instead of guessing which slots they define or modify.
function validDynamicBody(cir, slot, pc, consumed, offsets) {
  const d = view(cir), defined = new Uint8Array(64), capture = new Uint8Array(64);
  const constantAt = new Int16Array(64), stackDelta = new Array(64).fill(null);
  // Address roots: -2 unknown, -1 live guest register, otherwise an offset
  // supplied by the compiler's expanded proof. A load result is never a root.
  const addressRoot = new Int16Array(64), addressBias = new Array(64).fill(0n);
  const loadRoot = new Int16Array(64), loadAt = new Int16Array(64);
  defined.fill(1, 0, 16);
  capture.fill(1, 0, 16); // entry guest registers are live values
  constantAt.fill(-1);
  addressRoot.fill(-2);
  addressRoot.fill(-1, 0, 16);
  loadRoot.fill(-2);
  loadAt.fill(-1);
  stackDelta[4] = 0n; // x86-64 RSP at entry
  let stores = 0, returnOffset = -1, firstLoad = -1;
  let prefixSafe = true, tailSafe = true, tailCopies = true, wroteRsp = false;
  let subAt = -1, rspAt = -1;
  const signed32 = v => {
    const n = BigInt.asIntN(64, v);
    return n >= -0x80000000n && n <= 0x7fffffffn ? n : null;
  };
  for (let at = HEADER; at < cir.length; at += RECORD) {
    const op = d.getUint8(at), width = d.getUint8(at + 1);
    const dst = d.getUint8(at + 2), src = d.getUint8(at + 3);
    const src2 = d.getUint8(at + 4), mode = d.getUint8(at + 5);
    const imm = d.getBigUint64(at + 8, true);
    if (dst >= 64 || src >= 64 || src2 >= 64 || d.getUint16(at + 6, true) !== 0)
      return false;
    if (mode !== 1 && imm !== 0n) return false;
    // A RIP-relative target has one checked load, a pure temporary prefix,
    // and (for CALL) only its verified push afterwards.
    if (firstLoad < 0) {
      if (op === 12) firstLoad = at;
      else if (width !== 8 || dst < 16 ||
          !((op === 1 && mode === 1) || (op === 2 && mode === 0) ||
            (op === 3 && (mode === 0 || mode === 1)))) prefixSafe = false;
    } else {
      const copyTarget = op === 2 && width === 8 && mode === 0 &&
        dst >= 16 && loadAt[src] === firstLoad;
      if (!copyTarget) tailCopies = false;
      const push = (op === 13 && width === 8) ||
        (op === 4 && width === 8 && dst >= 16 && mode === 1 && src2 === 0 &&
          imm === 8n && stackDelta[src] === 0n && subAt < 0) ||
        (op === 1 && width === 8 && dst >= 16 && mode === 1) ||
        (op === 2 && width === 8 && mode === 0 &&
          (dst >= 16 || (dst === 4 && stackDelta[src] === -8n)));
      if (!push) tailSafe = false;
      if (op === 4) { if (subAt >= 0) tailSafe = false; subAt = at; }
      if (op === 2 && dst === 4) {
        if (rspAt >= 0 || stackDelta[src] !== -8n) tailSafe = false;
        wroteRsp = true; rspAt = at;
      }
    }
    if (op === 13) { // STORE: only the proven push of this CALL's return PC
      if (width !== 8 || dst !== 0 || (mode !== 0 && mode !== 1) ||
          !defined[src] || !defined[src2] || ++stores !== 1) return false;
      const atConst = constantAt[src2];
      const addressDelta = stackDelta[src] === null ? null :
        BigInt.asIntN(64, stackDelta[src] + (mode === 1 ? BigInt.asIntN(64, imm) : 0n));
      if (addressDelta !== -8n || atConst < 0 || !offsets.includes(atConst) ||
          d.getBigUint64(atConst, true) !== pc + BigInt(consumed)) return false;
      returnOffset = atConst;
      continue;
    }
    if (width !== 4 && width !== 8) return false;
    let nextCapture = 0, nextConstant = -1, nextStack = null;
    let nextRoot = -2, nextBias = 0n, nextLoadRoot = -2, nextLoadAt = -1;
    if (op === 1) { // CONST: only a compiler-listed literal is relocatable
      if (mode !== 1 || src !== 0 || src2 !== 0) return false;
      if (width === 8) {
        nextConstant = at + 8;
        if (offsets.includes(nextConstant)) nextRoot = nextConstant;
      }
    } else if (op === 2) { // COPY
      if (mode !== 0 || src2 !== 0 || !defined[src]) return false;
      if (width === 8) {
        nextCapture = capture[src];
        nextConstant = constantAt[src];
        nextStack = stackDelta[src];
        nextRoot = addressRoot[src];
        nextBias = addressBias[src];
        nextLoadRoot = loadRoot[src];
        nextLoadAt = loadAt[src];
      }
    } else if (op === 3 || op === 4) { // ADD/SUB without flag writes
      if ((mode !== 0 && mode !== 1) || !defined[src] ||
          (mode === 1 ? src2 !== 0 : !defined[src2])) return false;
      if (width === 8 && mode === 1 && stackDelta[src] !== null) {
        const delta = BigInt.asIntN(64, imm);
        nextStack = BigInt.asIntN(64, stackDelta[src] + (op === 3 ? delta : -delta));
      }
      if (width === 8 && op === 3 && mode === 1) {
        const root = addressRoot[src], delta = signed32(imm);
        if (root === -1) nextRoot = -1;
        else if (root >= 0 && delta !== null) {
          nextRoot = root;
          nextBias = addressBias[src] + delta;
        }
      }
    } else if (op === 12) { // LOAD: the loaded target is always a runtime value
      if (width !== 8 || (mode !== 0 && mode !== 1) || src2 !== 0 ||
          !defined[src] || stores) return false;
      if (at !== firstLoad) return false;
      const root = addressRoot[src];
      if (root === -1) {
        nextCapture = 2;
        nextLoadRoot = -1;
        nextLoadAt = at;
      } else if (root >= 0) {
        const disp = mode === 1 ? signed32(imm) : 0n;
        const effective = disp === null ? 0n : d.getBigUint64(root, true) + addressBias[src] + disp;
        const rel = effective - pc - BigInt(consumed);
        if (disp !== null && userPC(effective) && d.getUint16(34, true) === 1 &&
            consumed <= 15 && rel >= -0x80000000n && rel <= 0x7fffffffn) {
          nextCapture = 2;
          nextLoadRoot = root;
          nextLoadAt = at;
        } else return false;
      } else return false;
    } else {
      return false;
    }
    defined[dst] = 1;
    capture[dst] = nextCapture;
    constantAt[dst] = nextConstant;
    stackDelta[dst] = nextStack;
    addressRoot[dst] = nextRoot;
    addressBias[dst] = nextBias;
    loadRoot[dst] = nextLoadRoot;
    loadAt[dst] = nextLoadAt;
  }
  if (!defined[slot] || capture[slot] === 0 || (stores && stackDelta[4] !== -8n)) return false;
  const root = loadRoot[slot];
  // The address fixup and CALL return fixup must be distinct, and no fixup
  // may be silently treated as a dynamic target or left unexplained.
  if (loadAt[slot] >= 0) {
    if (!prefixSafe || !tailSafe || loadAt[slot] !== firstLoad ||
        (!stores && (!tailCopies || wroteRsp)) ||
        (stores && (!wroteRsp || subAt < 0 || subAt >= rspAt))) return false;
  } else if (firstLoad >= 0) return false;
  if (root >= 0 && (root === returnOffset || !offsets.includes(root))) return false;
  if (offsets.length !== (root >= 0 ? 1 : 0) + (stores ? 1 : 0)) return false;
  return constantAt[slot] < 0;
}

export function createPortableCir({maxBytes = 8 * 1024 * 1024, maxEntries = 4096,
    allowRel32 = false, pageWindows = false, contentSets = false, dynamicExit = false} = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 ||
      !Number.isSafeInteger(maxEntries) || maxEntries < 0 || typeof pageWindows !== 'boolean' ||
      typeof dynamicExit !== 'boolean')
    throw new RangeError('Invalid portable CIR budget or pageWindows option');
  const buckets = new Map(), shapes = new Map(), lru = new Map(), sourcePages = new Map();
  let bytesHeld = 0, storageHeld = 0, newest = null, frozen = false;
  let pageCount = 0, pageRefs = 0, filledHeld = 0;
  const counts = {lookups: 0, hits: 0, samePC: 0, diffPC: 0, indirectStored: 0, indirectHits: 0, indirectMoved: 0, misses: 0,
    remembers: 0, recorded: 0, rejected: 0, evictions: 0, bucketEvictions: 0, clears: 0,
    freezes: 0, frozenRejects: 0, farRecorded: 0, farHits: 0, noMask: 0, badHeader: 0, badRequest: 0, badBody: 0,
    pagesCreated: 0, pagesReleased: 0, pageReuses: 0, pageConflicts: 0, pageProbes: 0};

  // A page version is keyed by the source guest page, not the lookup PC.
  // Only observed ranges are comparable. A conflict never modifies a version
  // referenced by an older entry; a new version starts with just this input.
  function pageOverlap(page, off, bytes) {
    const end = off + bytes.length;
    let overlap = 0;
    for (const [lo, hi] of page.ranges) {
      const a = Math.max(lo, off), b = Math.min(hi, end);
      if (a >= b) continue;
      for (let i = a; i < b; ++i) if (page.data[i] !== bytes[i - off]) return -1;
      overlap += b - a;
    }
    return overlap;
  }
  function findPage(base, off, bytes) {
    const versions = sourcePages.get(base);
    if (!versions) return null;
    let best = null, score = -1;
    // Limit work on rapidly self-modifying pages. Older versions remain valid
    // for existing entries; skipping them can only reduce sharing.
    for (let i = versions.length - 1, n = 0; i >= 0 && n < MAX_PAGE_PROBES; --i, ++n) {
      ++counts.pageProbes;
      const p = versions[i], match = pageOverlap(p, off, bytes);
      if (match < 0) { ++counts.pageConflicts; continue; }
      if (match > score) { best = p; score = match; }
      if (score === bytes.length) break;
    }
    return best;
  }
  function newPage(base) {
    const data = new Uint8Array(PAGE);
    const page = {base, data, words:new Uint32Array(data.buffer), ranges:[], filled:0, refs:0};
    let versions = sourcePages.get(base);
    if (!versions) { versions = []; sourcePages.set(base, versions); }
    versions.push(page);
    ++pageCount; ++counts.pagesCreated; storageHeld += PAGE;
    return page;
  }
  function releasePage(page) {
    --page.refs; --pageRefs;
    if (page.refs) return;
    const versions = sourcePages.get(page.base), i = versions.indexOf(page);
    if (i !== -1) versions.splice(i, 1);
    if (!versions.length) sourcePages.delete(page.base);
    --pageCount; ++counts.pagesReleased;
    filledHeld -= page.filled; storageHeld -= PAGE;
  }
  function fillPage(page, off, bytes) {
    const end = off + bytes.length, ranges = page.ranges;
    let cursor = off, added = 0;
    // Copy only gaps inside the supplied view. Never read the rest of a guest
    // page, and never overwrite bytes previously observed in this version.
    for (const [lo, hi] of ranges) {
      if (hi <= cursor) continue;
      if (lo >= end) break;
      if (lo > cursor) {
        const stop = Math.min(lo, end);
        for (let i = cursor; i < stop; ++i) page.data[i] = bytes[i - off];
        added += stop - cursor;
      }
      cursor = Math.max(cursor, hi);
      if (cursor >= end) break;
    }
    if (cursor < end) {
      for (let i = cursor; i < end; ++i) page.data[i] = bytes[i - off];
      added += end - cursor;
    }
    if (!added) return;
    let first = 0, last, lo = off, hi = end;
    while (first < ranges.length && ranges[first][1] < lo) ++first;
    last = first;
    while (last < ranges.length && ranges[last][0] <= hi) {
      lo = Math.min(lo, ranges[last][0]); hi = Math.max(hi, ranges[last][1]); ++last;
    }
    ranges.splice(first, last - first, [lo, hi]);
    page.filled += added; filledHeld += added;
  }
  function trimGroup(shape, off, len, limit, pages) {
    const group = shapeGroup(shape, off, len, limit, pages);
    if (group && group.entries.length >= BUCKET_LIMIT) {
      remove(group.entries[0]); ++counts.evictions; ++counts.bucketEvictions;
    }
  }

  // The prefix index speeds lookup. Shape groups retain the original
  // per-(offset, limit, pages, length) cap, optionally split by prefix.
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
    if (entry.page) releasePage(entry.page);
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
    const proof = readProof(pc, cir, mask, consumed, allowRel32, dynamicExit);
    if (!proof || view(cir).getUint16(34, true) > limit) { ++counts.badHeader; return reject(); }
    const offsets = readFixups(cir, fixups);
    if (!offsets || (proof.dynamicSlot !== undefined &&
        !validDynamicBody(cir, proof.dynamicSlot, pc, consumed, offsets))) {
      ++counts.badBody; return reject();
    }
    // A page plus this entry must fit even after all other entries are gone.
    // Check before removing an older version or evicting anything.
    if (pageWindows && PAGE + cir.length + 2 * offsets.length > maxBytes) {
      ++counts.badRequest; return reject();
    }
    const requestShape = shapeKey(off, bytes.length, limit, pages);
    const key = bucketKey(requestShape, bytes);
    // Two libraries commonly put functions at the same page offset. Give
    // unrelated code prefixes independent victim sets. Neither the lookup
    // predicate nor the global entry and storage limits are relaxed.
    const shape = contentSets ? key : requestShape;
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
    let page = null;
    if (pageWindows) {
      trimGroup(shape, off, bytes.length, limit, pages);
      const base = pc & ~4095n, entryBytes = cir.length + 2 * offsets.length;
      page = findPage(base, off, bytes);
      while (lru.size >= maxEntries ||
          storageHeld + entryBytes + (page ? 0 : PAGE) > maxBytes) {
        remove(lru.keys().next().value);
        ++counts.evictions;
        // Eviction may have released the selected page's final reference.
        if (page && !page.refs) page = null;
      }
      if (page) ++counts.pageReuses;
      else page = newPage(base);
      fillPage(page, off, bytes);
      ++page.refs; ++pageRefs;
    } else {
      // Preserve the original per-entry budget and eviction behavior.
      while (lru.size >= maxEntries || bytesHeld + size > maxBytes) {
        remove(lru.keys().next().value);
        ++counts.evictions;
      }
      trimGroup(shape, off, bytes.length, limit, pages);
    }
    let group = shapeGroup(shape, off, bytes.length, limit, pages);
    if (!group) {
      group = {off, len:bytes.length, limit, pages, entries:[]};
      let groups = shapes.get(shape);
      if (!groups) { groups = []; shapes.set(shape, groups); }
      groups.push(group);
    }
    bucket = buckets.get(key);
    if (!bucket) { bucket = []; buckets.set(key, bucket); }
    // Legacy: code + CIR + offsets. Page mode: CIR + offsets only; code
    // resides in the referenced source-page version. All writes are owned.
    const cirAt = page ? 0 : bytes.length, fixAt = cirAt + cir.length;
    const storage = new Uint8Array(fixAt + 2 * offsets.length);
    if (!page) storage.set(bytes, 0);
    storage.set(cir, cirAt);
    // The view points only at our owned storage. The extrema let lookup reject
    // an out-of-range relocation before copying a candidate or building its
    // result descriptors. A common signed delta preserves their ordering.
    const fixView = offsets.length ? new DataView(storage.buffer, cirAt, cir.length) : null;
    let fixMin = 0n, fixMax = 0n;
    for (let i = 0; i < offsets.length; ++i) {
      storage[fixAt + 2*i] = offsets[i] & 255;
      storage[fixAt + 2*i + 1] = offsets[i] >>> 8;
      const value = fixView.getBigUint64(offsets[i], true);
      if (i === 0 || value < fixMin) fixMin = value;
      if (i === 0 || value > fixMax) fixMax = value;
    }
    const entry = {key, shape, group, pc, off, limit, pages, consumed, mask, ...proof, size,
      codeLen:bytes.length, cirLen:cir.length, fixupCount:offsets.length,
      fixView, fixMin, fixMax, storage, page,
      words:page ? null : new Uint32Array(storage.buffer, 0, Math.floor(bytes.length / 4))};
    bucket.push(entry);
    group.entries.push(entry);
    lru.set(entry, true);
    newest = entry;
    bytesHeld += size;
    storageHeld += storage.length;
    if (allowRel32 && ((mask & 4 && !inPage(pc, proof.taken)) ||
        (mask & 2 && !inPage(pc, proof.fall)))) ++counts.farRecorded;
    if (proof.dynamicSlot !== undefined) ++counts.indirectStored;
    ++counts.recorded;
    return true;
  }
  function lookupImpl(pc, bytes, limit, pages, record) {
    // Record lookups are accounted separately by the bridge. They may touch
    // the live LRU, but must not change the verify-phase proof counters.
    if (record && frozen) return null;
    if (!record) ++counts.lookups;
    const off = requestOffset(pc, bytes, limit, pages);
    if (off >= 0) {
      const shape = shapeKey(off, bytes.length, limit, pages);
      const bucket = buckets.get(bucketKey(shape, bytes));
      if (bucket) {
        // Prefer an exact source PC during recording. Only then consider the
        // normal proven relocation path, which checks every byte and fixup.
        for (let pass = 0; pass < (record ? 2 : 1); ++pass) {
          for (let i = bucket.length - 1; i >= 0; --i) {
            const entry = bucket[i];
            if (record && (pass === 0 ? entry.pc !== pc : entry.pc === pc)) continue;
            if (!sameRequest(entry, off, bytes, limit, pages)) continue;
            const moved = pc !== entry.pc;
            const delta = moved ? pc - entry.pc : 0n;
            const fall = moved && entry.mask === 7 ? entry.fall + delta : entry.fall;
            const taken = moved && (entry.mask & 4) ? entry.taken + delta : entry.taken;
            if (moved && ((entry.mask === 7 && !branchAddress(pc, fall, allowRel32)) ||
                ((entry.mask & 4) && !branchAddress(pc, taken, allowRel32)))) continue;
            if (moved && entry.fixupCount &&
                (entry.fixMin + delta <= 0n || entry.fixMax + delta >= USER_END)) continue;
            // Only materialize after every relocation is known to be valid.
            // The public result remains independently mutable even when frozen.
            const cirAt = entry.page ? 0 : entry.codeLen;
            const cir = entry.storage.slice(cirAt, cirAt + entry.cirLen);
            if (moved) {
              writeUserPC(cir, 8, pc);
              if (entry.mask & 2) writeUserPC(cir, 16, fall);
              if (entry.mask & 4) writeUserPC(cir, 24, taken);
            }
            const fixups = new Array(entry.fixupCount);
            for (let j = 0; j < entry.fixupCount; ++j) {
              const at = cirAt + entry.cirLen + 2*j;
              const offset = entry.storage[at] | (entry.storage[at + 1] << 8);
              if (moved)
                writeUserPC(cir, offset, entry.fixView.getBigUint64(offset, true) + delta);
              fixups[j] = {offset, width:8};
            }
            touch(entry, bucket);
            if (!record) {
              if (allowRel32 && ((entry.mask & 4 && !inPage(pc, taken)) ||
                  (entry.mask & 2 && !inPage(pc, fall)))) ++counts.farHits;
              ++counts.hits;
              if (cir[32]===5) {
                ++counts.indirectHits;
                if (moved) ++counts.indirectMoved;
              }
              if (moved) ++counts.diffPC; else ++counts.samePC;
            }
            return {cir, consumed:entry.consumed, sourcePC:entry.pc, mask:entry.mask, fixups};
          }
          }
      }
    }
    if (!record) ++counts.misses;
    return null;
  }
  function lookup(pc, bytes, limit, pages) { return lookupImpl(pc, bytes, limit, pages, false); }
  function lookupRecord(pc, bytes, limit, pages) { return lookupImpl(pc, bytes, limit, pages, true); }
  function freeze() {
    if (!frozen) { frozen = true; ++counts.freezes; }
  }
  function clear() {
    buckets.clear();
    shapes.clear();
    lru.clear();
    sourcePages.clear();
    counts.pagesReleased += pageCount;
    bytesHeld = 0;
    storageHeld = 0;
    pageCount = 0; pageRefs = 0; filledHeld = 0;
    newest = null;
    frozen = false;
    ++counts.clears;
  }
  function snapshot() {
    // In page mode the budget includes complete owned pages and packed
    // offsets. In legacy mode bytes retains the original code+CIR accounting.
    // Map/object overhead is bounded separately by entries and pages.
    const bytes = pageWindows ? storageHeld : bytesHeld;
    return {...counts, entries:lru.size, bytes, retainedBytes:bytes, logicalBytes:bytesHeld,
      storageBytes:storageHeld, pageWindows, pageCount, pageRefs, pageFilledBytes:filledHeld,
      pageStorageBytes:pageCount * PAGE, frozen};
  }
  return {remember, lookup, lookupRecord, freeze, clear, snapshot};
}
