// SPDX-License-Identifier: MIT
// Memoize only the compiler's request for more instruction bytes. No page
// address, mapping, permission, fault or compiled block is retained.
const MAX_ENTRIES=256, MAX_BYTES=4096, MAX_BUCKET=16;

export function isDemandRequest(pc,bytes,limit,pages) {
  return typeof pc==='bigint' && pc>0n && pc<(1n<<47n) &&
    bytes instanceof Uint8Array &&
    !(typeof SharedArrayBuffer!=='undefined' && bytes.buffer instanceof SharedArrayBuffer) &&
    bytes.length>0 && bytes.length<15 && pc+BigInt(bytes.length)<(1n<<47n) &&
    Number(pc&4095n)+bytes.length===4096 &&
    Number.isSafeInteger(limit) && limit>0 && limit<=256 &&
    Number.isSafeInteger(pages) && pages>0 && pages<=262144;
}

export function createDemandMemo() {
  const buckets=new Map(), lru=new Map();
  let held=0, released=false;
  const counts={lookups:0,hits:0,verified:0,replayed:0,coldReplayed:0,jitReplayed:0,
    stored:0,evictions:0,bucketEvictions:0,mismatched:0,rejected:0};
  function key(kind,phase,pc,bytes,limit,pages) {
    let hash=0x811c9dc5;
    for (let i=0;i<bytes.length;++i) hash=Math.imul(hash^bytes[i],0x01000193);
    return kind+':'+phase+':'+Number(pc&4095n)+':'+bytes.length+':'+limit+':'+pages+':'+(hash>>>0);
  }
  function validKind(kind,phase) {
    return (kind==='cold' || kind==='jit') && typeof phase==='string';
  }
  function find(bucket,bytes) {
    if (!bucket) return null;
    candidate: for (const entry of bucket) {
      if (entry.bytes.length!==bytes.length) continue;
      for (let i=0;i<bytes.length;++i) if (entry.bytes[i]!==bytes[i]) continue candidate;
      return entry;
    }
    return null;
  }
  function remove(entry) {
    if (!lru.delete(entry)) return;
    held-=entry.bytes.length;
    const bucket=buckets.get(entry.key), index=bucket.indexOf(entry);
    if (index!==-1) bucket.splice(index,1);
    if (!bucket.length) buckets.delete(entry.key);
  }
  function validResult(pc,bytes,result,noBranch) {
    return noBranch===true && result!==null && typeof result==='object' &&
      result.needPage===pc+BigInt(bytes.length) && Object.keys(result).length===1;
  }
  function lookup(kind,phase,pc,bytes,limit,pages) {
    if (released || !validKind(kind,phase) || !isDemandRequest(pc,bytes,limit,pages)) return false;
    ++counts.lookups;
    const entry=find(buckets.get(key(kind,phase,pc,bytes,limit,pages)),bytes);
    if (!entry) return false;
    lru.delete(entry); lru.set(entry,true);
    ++counts.hits;
    return true;
  }
  function remember(kind,phase,pc,bytes,limit,pages,result,noBranch) {
    if (released || !validKind(kind,phase) || !isDemandRequest(pc,bytes,limit,pages) ||
        !validResult(pc,bytes,result,noBranch)) {
      ++counts.rejected;
      return false;
    }
    const k=key(kind,phase,pc,bytes,limit,pages);
    let bucket=buckets.get(k);
    if (find(bucket,bytes)) return true;
    while (lru.size>=MAX_ENTRIES || held+bytes.length>MAX_BYTES) {
      remove(lru.keys().next().value); ++counts.evictions;
    }
    if (bucket && !bucket.length) bucket=undefined;
    if (bucket && bucket.length>=MAX_BUCKET) {
      remove(bucket[0]); ++counts.evictions; ++counts.bucketEvictions;
      if (!bucket.length) bucket=undefined;
    }
    if (!bucket) { bucket=[]; buckets.set(k,bucket); }
    const entry={key:k,bytes:new Uint8Array(bytes)};
    bucket.push(entry); lru.set(entry,true); held+=bytes.length; ++counts.stored;
    return true;
  }
  function verify(pc,bytes,result,noBranch) {
    if (!validResult(pc,bytes,result,noBranch)) {
      ++counts.mismatched;
      throw Error('Fresh compiler disagrees with the cached instruction demand');
    }
    ++counts.verified;
  }
  function replay(kind) {
    if (kind==='cold') ++counts.coldReplayed;
    else if (kind==='jit') ++counts.jitReplayed;
    else throw Error('Invalid instruction demand kind');
    ++counts.replayed;
  }
  function clear() {
    buckets.clear(); lru.clear(); held=0; released=true;
  }
  function snapshot() {
    return {...counts,entries:lru.size,bytes:held,maxEntries:MAX_ENTRIES,maxBytes:MAX_BYTES,released};
  }
  return {lookup,remember,verify,replay,clear,snapshot};
}
