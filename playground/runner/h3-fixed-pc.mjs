// SPDX-License-Identifier: MIT
// Per-VM memo for trusted, single-page JIT results under one fixed policy.
// The caller checks compiler eligibility, excludes branch-page requests and
// reauthorizes each installation. This memo never relocates or executes code.
const MAX_BUCKET=32;
const bytesView=b=>b instanceof Uint8Array &&
  Object.prototype.toString.call(b.buffer)!=='[object SharedArrayBuffer]';
function request(kind,pc,bytes,limit,pages) {
  return kind==='jit' && typeof pc==='bigint' && pc>0n && pc<(1n<<47n) &&
    bytesView(bytes) && bytes.length>0 && bytes.length<=4096-Number(pc&4095n) &&
    Number.isSafeInteger(limit) && limit>0 && limit<=256 &&
    Number.isSafeInteger(pages) && pages>0 && pages<=262144;
}
function key(pc,bytes,limit,pages) {
  let h=bytes.length;
  for (let i=0;i<Math.min(8,bytes.length);++i) h=Math.imul(h^bytes[i],0x85ebca6b);
  for (let i=Math.max(8,bytes.length-4);i<bytes.length;++i) h=Math.imul(h^bytes[i],0xc2b2ae35);
  return pc.toString(16)+':'+limit+':'+pages+':'+bytes.length+':'+(h>>>0);
}
function equal(a,b) {
  if (a.length!==b.length) return false;
  for (let i=0;i<a.length;++i) if (a[i]!==b[i]) return false;
  return true;
}
// Only the minimal successful result is accepted. Binary validation and
// publication remain with the normal Module/Instance installation path.
function decodedResult(result,limit) {
  if (!result || typeof result!=='object' || Reflect.ownKeys(result).length!==2 ||
      !Object.hasOwn(result,'block') || !Object.hasOwn(result,'telemetry') ||
      'needPage' in result || 'needBranchPage' in result || 'branchPage' in result ||
      'coldIR' in result || 'coldDeclined' in result || 'decline' in result) return 0;
  const b=result.block, t=result.telemetry;
  if (!bytesView(b) || b.length<=8 || b[0]!==0 || b[1]!==97 || b[2]!==115 ||
      b[3]!==109 || b[4]!==1 || b[5]!==0 || b[6]!==0 || b[7]!==0 ||
      !t || typeof t!=='object' || Reflect.ownKeys(t).length!==1 || !Object.hasOwn(t,'decoded') ||
      !Number.isSafeInteger(t.decoded) || t.decoded<1 || t.decoded>limit) return 0;
  return t.decoded;
}

export function createFixedPcMemo({maxBytes=8*1024*1024,maxEntries=4096}={}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes<0 || !Number.isSafeInteger(maxEntries) || maxEntries<0)
    throw new RangeError('Invalid fixed PC memo budget');
  const buckets=new Map(), lru=new Map();
  const counts={hits:0,misses:0,stored:0,evictions:0,conflicts:0};
  let held=0, released=false;
  function touch(e) { lru.delete(e); lru.set(e,true); }
  function remove(e) {
    if (!lru.delete(e)) return;
    held-=e.size;
    const bucket=buckets.get(e.key);
    bucket.splice(bucket.indexOf(e),1);
    if (!bucket.length) buckets.delete(e.key);
  }
  function find(bucket,bytes) {
    if (bucket) for (const e of bucket) if (equal(e.code,bytes)) return e;
    return null;
  }
  function remember(kind,pc,bytes,limit,pages,result,consumed) {
    if (released || !request(kind,pc,bytes,limit,pages) ||
        !Number.isSafeInteger(consumed) || consumed<1 || consumed>bytes.length) return false;
    const decoded=decodedResult(result,limit);
    if (!decoded) return false;
    const k=key(pc,bytes,limit,pages);
    let bucket=buckets.get(k), e=find(bucket,bytes);
    if (e) {
      if (e.blocked) return false;
      if (e.consumed!==consumed || e.decoded!==decoded || !equal(e.block,result.block)) {
        held-=e.size-e.code.length;
        e.size=e.code.length; e.block=null; e.blocked=true;
        ++counts.conflicts; touch(e);
        return false;
      }
      touch(e);
      return true;
    }
    const size=bytes.length+result.block.length;
    if (!maxEntries || size>maxBytes) return false;
    while (lru.size>=maxEntries || held+size>maxBytes) {
      remove(lru.keys().next().value); ++counts.evictions;
    }
    bucket=buckets.get(k);
    if (bucket && bucket.length>=MAX_BUCKET) {
      remove(bucket[0]); ++counts.evictions; bucket=buckets.get(k);
    }
    if (!bucket) { bucket=[]; buckets.set(k,bucket); }
    e={key:k,code:new Uint8Array(bytes),block:new Uint8Array(result.block),
      decoded,consumed,size,blocked:false};
    bucket.push(e); lru.set(e,true); held+=size; ++counts.stored;
    return true;
  }
  function lookup(kind,pc,bytes,limit,pages) {
    if (!released && request(kind,pc,bytes,limit,pages)) {
      const e=find(buckets.get(key(pc,bytes,limit,pages)),bytes);
      if (e && !e.blocked) {
        touch(e); ++counts.hits;
        return {result:{block:new Uint8Array(e.block),telemetry:{decoded:e.decoded}},consumed:e.consumed};
      }
    }
    ++counts.misses;
    return null;
  }
  function snapshot() { return {...counts,entries:lru.size,bytes:held,released}; }
  function release() {
    if (released) return;
    released=true; buckets.clear(); lru.clear(); held=0;
  }
  return {remember,lookup,snapshot,release};
}
