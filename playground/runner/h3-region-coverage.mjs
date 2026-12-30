// SPDX-License-Identifier: MIT
// Diagnostic only. Observed regions are never returned as executable artifacts
// or used for authorization. A match estimates an opportunity, not a reusable
// translation: it says nothing about entry state, permissions, or codegen.
const PAGE = 4096;
const MAX_REGIONS = 2048;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_NODES = 65536;
const MAX_BUCKET = 64;
const MAX_OFFSETS = 256;

function prefix(bytes, start, length) {
  let word = 0;
  for (let i = 0; i < length; ++i) word |= bytes[start + i] << (8 * i);
  return word >>> 0;
}

function equalRange(a, at, b, start, length) {
  for (let i = 0; i < length; ++i) if (a[at + i] !== b[start + i]) return false;
  return true;
}

export function createRegionCoverage() {
  // Index actual interior block starts by page offset. A short prefix only
  // filters candidates; the entire remaining region must compare equal.
  const buckets = new Array(PAGE);
  const regions = new Map(); // FIFO by first insertion; one version per entry PC.
  let storageBytes = 0, nodes = 0, indexedNodes = 0;
  const counts = {
    observations: 0, unavailable: 0, valid: 0, invalid: 0, boundaryCandidates: 0,
    prefixMisses: 0, shortInputs: 0, signatureConflicts: 0,
    covered: 0, samePC: 0, otherPC: 0, fullSamePC: 0, fullOtherPC: 0,
    coveredBytes: 0, samePCBytes: 0, otherPCBytes: 0,
    stored: 0, duplicateRegions: 0, replacements: 0, evictions: 0,
    indexEvictions: 0, clears: 0,
  };

  function remove(region) {
    regions.delete(region.pc);
    storageBytes -= region.data.length;
    nodes -= region.nodes.length;
    for (const node of region.nodes) {
      if (!node.indexed) continue;
      const bucket = buckets[node.pageOffset];
      bucket.splice(bucket.indexOf(node), 1);
      if (!bucket.length) buckets[node.pageOffset] = undefined;
      node.indexed = false;
      --indexedNodes;
    }
  }

  function observe(pc, bytes, offsets, consumed) {
    ++counts.observations;
    if (offsets.length===0) { ++counts.unavailable; return; }
    const shared = typeof SharedArrayBuffer !== 'undefined' &&
      bytes instanceof Uint8Array && bytes.buffer instanceof SharedArrayBuffer;
    if (typeof pc !== 'bigint' || pc < 0n || pc >= (1n << 64n) ||
        !(bytes instanceof Uint8Array) || shared ||
        !Number.isSafeInteger(consumed) || consumed < 1 || consumed > bytes.length ||
        !(Array.isArray(offsets) || (ArrayBuffer.isView(offsets) && !(offsets instanceof DataView))) ||
        !Number.isSafeInteger(offsets.length) || offsets.length < 1 || offsets.length > MAX_OFFSETS) {
      ++counts.invalid;
      return;
    }
    const pageOffset = Number(pc & 4095n);
    if (bytes.length > PAGE - pageOffset) { ++counts.invalid; return; }
    const starts = new Set();
    for (const offset of offsets) {
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= consumed) {
        ++counts.invalid;
        return;
      }
      starts.add(offset);
    }
    if (!starts.has(0)) { ++counts.invalid; return; }
    ++counts.valid;

    // Query before inserting this compilation. The same absolute target PC
    // and a different PC at the same page offset are counted independently.
    const bucket = buckets[pageOffset];
    if (bucket?.length) {
      ++counts.boundaryCandidates;
      let matchedPrefix = false, short = false, conflict = false;
      let same = 0, other = 0;
      for (const node of bucket) {
        const {region, relative, prefixLength, signature} = node;
        const remaining = region.data.length - relative;
        if (bytes.length < prefixLength) { short = true; continue; }
        if (prefix(bytes, 0, prefixLength) !== signature) continue;
        matchedPrefix = true;
        if (bytes.length < remaining) { short = true; continue; }
        if (!equalRange(region.data, relative + prefixLength, bytes, prefixLength,
                        remaining - prefixLength)) {
          conflict = true;
          continue;
        }
        if (region.pc + BigInt(relative) === pc) same = Math.max(same, remaining);
        else other = Math.max(other, remaining);
      }
      if (!matchedPrefix) ++counts.prefixMisses;
      if (short) ++counts.shortInputs;
      if (conflict) ++counts.signatureConflicts;
      if (same) { ++counts.samePC; counts.samePCBytes += same; }
      if (other) { ++counts.otherPC; counts.otherPCBytes += other; }
      // Full means the *new* request's decoded extent fits the older suffix.
      // Neither suffix match certifies state, reachability or a reusable lease.
      if (same >= consumed) ++counts.fullSamePC;
      if (other >= consumed) ++counts.fullOtherPC;
      if (same || other) {
        ++counts.covered;
        counts.coveredBytes += Math.max(same, other);
      }
    }

    starts.delete(0);
    if (!starts.size) return;
    const ordered = [...starts].sort((a, b) => a - b);
    const prior = regions.get(pc);
    if (prior) {
      if (prior.data.length === consumed && prior.nodes.length === ordered.length &&
          prior.nodes.every((node, i) => node.indexed && node.relative === ordered[i]) &&
          equalRange(prior.data, 0, bytes, 0, consumed)) {
        ++counts.duplicateRegions;
        return;
      }
      remove(prior);
      ++counts.replacements;
    }
    while (regions.size >= MAX_REGIONS || storageBytes + consumed > MAX_BYTES ||
           nodes + ordered.length > MAX_NODES) {
      remove(regions.values().next().value);
      ++counts.evictions;
    }
    // Own the exact bytes, including holes between noncontiguous blocks.
    // A Buffer's slice may alias its source, so copy explicitly.
    const data = new Uint8Array(consumed);
    data.set(bytes.subarray(0, consumed));
    const region = {pc, data, nodes: []};
    regions.set(pc, region);
    storageBytes += consumed;
    for (const relative of ordered) {
      const at = pageOffset + relative;
      const prefixLength = Math.min(4, consumed - relative);
      const node = {region, relative, pageOffset: at, prefixLength,
        signature: prefix(data, relative, prefixLength), indexed: true};
      const bucket = buckets[at] ?? (buckets[at] = []);
      if (bucket.length === MAX_BUCKET) {
        bucket.shift().indexed = false;
        --indexedNodes;
        ++counts.indexEvictions;
      }
      bucket.push(node);
      region.nodes.push(node);
      ++nodes;
      ++indexedNodes;
    }
    ++counts.stored;
  }

  function snapshot() {
    return {...counts, entries: regions.size, storageBytes, nodes, indexedNodes,
      limits: {regions: MAX_REGIONS, bytes: MAX_BYTES, nodes: MAX_NODES, perOffset: MAX_BUCKET}};
  }

  function clear() {
    regions.clear();
    buckets.fill(undefined);
    storageBytes = nodes = indexedNodes = 0;
    ++counts.clears;
  }

  return {observe, snapshot, clear};
}
