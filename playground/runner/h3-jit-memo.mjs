// SPDX-License-Identifier: MIT
// Per-VM, fixed-policy H3 code-generation memo. The caller owns admission,
// snapshot authorization and the write freeze. This module never installs or
// executes a block. In particular, the wafex.pc section identifies the field
// to patch; it does NOT prove that the rest of the module is PC independent.
// Before executing a moved result, the caller must independently establish
// that contract (or compare with a fresh compilation). Reauthorize on every
// use exactly as for a fresh compilation.
const MAX_ENTRIES=8192;
const MAX_BYTES=32*1024*1024;
const MAX_BUCKET=64;
const MAX_METADATA=65536;
// Optional store diagnostics are bounded even for a single crowded offset.
const SHAPE_CANDIDATES=64, SHAPE_COMPARE_BYTES=65536;
const NAME=[119,97,102,101,120,46,112,99]; // wafex.pc
const FRAME_NAME=[119,97,102,101,120,46,102,112]; // wafex.fp
const ALIGNED_NAME=[119,97,102,101,120,46,97,112]; // wafex.ap
const encoder=new TextEncoder();
const decoder=new TextDecoder('utf-8',{fatal:true});
const extraFields=new Set(['coldDeclined','rejectReason','rejectOpName']);

function byteView(x) {
  return x instanceof Uint8Array &&
    !(typeof SharedArrayBuffer!=='undefined' && x.buffer instanceof SharedArrayBuffer);
}
function pcBits(pc) {
  if (typeof pc!=='bigint' || pc<-(1n<<63n) || pc>0xffffffffffffffffn) return null;
  return BigInt.asUintN(64,pc);
}
// Only the dispatcher's second, authorized fetch may supply this shape.
// The first fetch is still compiled normally and must return NeedPage.
export function isBoundaryJitRequest(pc,bytes,limit) {
  return typeof pc==='bigint' && pc>0n && pc+14n<(1n<<47n) &&
    byteView(bytes) && bytes.length===15 && limit===1 &&
    Number(pc&4095n)>4081;
}
function request(pc,bytes,limit,pages,boundary) {
  const bits=pcBits(pc);
  return bits!==null && byteView(bytes) && bytes.length>0 &&
    (bytes.length<=4096-Number(bits&4095n) ||
      (boundary && isBoundaryJitRequest(pc,bytes,limit))) &&
    Number.isSafeInteger(limit) && limit>0 && limit<=256 &&
    Number.isSafeInteger(pages) && pages>0 && pages<=262144;
}
function bucketKey(pc,bytes,limit,pages) {
  let prefix='';
  for (let i=0;i<Math.min(8,bytes.length);++i) prefix+=String.fromCharCode(bytes[i]);
  return Number(pc&4095n)+':'+bytes.length+':'+limit+':'+pages+':'+prefix;
}
function sameBytes(a,b,n=a.length) {
  if (a.length!==b.length) return false;
  for (let i=0;i<n;++i) if (a[i]!==b[i]) return false;
  return true;
}
function readULEB32(bytes,start,end) {
  let value=0, scale=1, p=start;
  for (let i=0;i<5 && p<end;++i) {
    const b=bytes[p++];
    if (i===4 && (b&0xf0)!==0) return null;
    value+=(b&127)*scale;
    if (!(b&128)) return {value,next:p};
    scale*=128;
  }
  return null;
}
// Check section boundaries, not just a byte pattern at the end of a code
// section. The producer must supply exactly one canonical, final wafex.pc
// custom section: 00 11 08 "wafex.pc" <little-endian u64>.
function pcField(block,pc,frame=false,aligned=false) {
  const expected=aligned ? ALIGNED_NAME : frame ? FRAME_NAME : NAME;
  if (!byteView(block) || block.length<27 ||
      block[0]!==0 || block[1]!==97 || block[2]!==115 || block[3]!==109 ||
      block[4]!==1 || block[5]!==0 || block[6]!==0 || block[7]!==0) return -1;
  let p=8, found=-1;
  while (p<block.length) {
    const section=p, id=block[p++];
    if (id>13) return -1;
    const size=readULEB32(block,p,block.length);
    if (!size || size.value>block.length-size.next) return -1;
    const end=size.next+size.value;
    if (id===0) {
      const name=readULEB32(block,size.next,end);
      if (!name || name.value>end-name.next) return -1;
      const matches=pattern=>{
        if (name.value!==pattern.length) return false;
        for (let i=0;i<pattern.length;++i) if (block[name.next+i]!==pattern[i]) return false;
        return true;
      };
      // Mixed binding metadata is never a valid template.
      if ([NAME,FRAME_NAME,ALIGNED_NAME].some(name=>name!==expected && matches(name))) return -1;
      if (matches(expected)) {
        if (found!==-1 || section!==block.length-19 || end!==block.length ||
            block[section+1]!==17 || block[section+2]!==8 ||
            name.next+name.value!==section+11 || end-name.next-name.value!==8) return -1;
        const view=new DataView(block.buffer,block.byteOffset,block.byteLength);
        if (view.getBigUint64(name.next+name.value,true)!==pc) return -1;
        found=name.next+name.value;
      }
    }
    p=end;
  }
  return found;
}
function metadataBytes(result,limit) {
  if (!result || !result.telemetry || typeof result.telemetry!=='object' ||
      Array.isArray(result.telemetry) ||
      !Number.isSafeInteger(result.telemetry.decoded) ||
      result.telemetry.decoded<1 || result.telemetry.decoded>limit ||
      Object.keys(result).some(k=>k!=='block' && k!=='telemetry' && !extraFields.has(k)))
    return null;
  const {block:unused,...meta}=result;
  try {
    // Store plain compiler diagnostics only; no live views, functions or
    // handles. Unsupported telemetry is a miss rather than a lossy copy.
    const json=JSON.stringify(meta,(_key,value)=>{
      if (value===null || typeof value==='string' || typeof value==='boolean') return value;
      if (typeof value==='number' && Number.isFinite(value) && !Object.is(value,-0)) return value;
      if (Array.isArray(value)) return value;
      if (typeof value==='object' &&
          (Object.getPrototypeOf(value)===Object.prototype || Object.getPrototypeOf(value)===null))
        return value;
      throw Error('Non-JSON compiler telemetry');
    });
    if (json.length>MAX_METADATA) return null;
    const bytes=encoder.encode(json);
    return bytes.length<=MAX_METADATA ? bytes : null;
  } catch { return null; }
}

// Compare complete modules, including the current PC in the validated trailer.
export function matchesJitBlock(fresh,cached,pc,sourcePC,frame,alignedOrigin=false) {
  if (!byteView(fresh) || !byteView(cached) || fresh.length!==cached.length) return false;
  if (!frame) return sameBytes(fresh,cached);
  if (alignedOrigin && pcField(fresh,pc,true,true)>=0) {
    // ap retains its original trailer. Both trailers are validated before
    // comparing every other byte, and the root page offset must be unchanged.
    return typeof sourcePC==='bigint' && (pc&4095n)===(sourcePC&4095n) &&
      pcField(cached,sourcePC,true,true)>=0 && sameBytes(fresh,cached,fresh.length-8);
  }
  return pcField(fresh,pc,true)>=0 && pcField(cached,sourcePC,true)>=0 && sameBytes(fresh,cached);
}
// Each memo accepts exactly one ABI. Frame blocks read the live entry RIP.
// This describes the complete live single-page fetch, not a decoded prefix.
export function isPfnJitRequest(pc,bytes,limit,pages) {
  return typeof pc==='bigint' && pc>0n && pc<(1n<<47n) && byteView(bytes) &&
    bytes.length>0 && bytes.length<=960 && Number(pc&4095n)+bytes.length<=4096 &&
    Number.isSafeInteger(limit) && limit>0 && limit<=64 &&
    Number.isSafeInteger(pages) && pages>0 && pages<=262144;
}
export function isPfnFrameBlock(block,pc) {
  return typeof pc==='bigint' && pc>0n && pc<(1n<<47n) && pcField(block,pc,true)>=0;
}
export function isAlignedFrameBlock(block,pc) {
  return typeof pc==='bigint' && pc>0n && pc<(1n<<47n) && pcField(block,pc,true,true)>=0;
}
export function createJitMemo({frame=false,protect=false,room=false,small=false,boundary=false,pfn=false,rebalance=false,alignedOrigin=false,storeShapeStats=false}={}) {
  if (typeof storeShapeStats!=='boolean') throw new TypeError('Invalid store diagnostics option');
  if (typeof boundary!=='boolean' || typeof pfn!=='boolean' || ((boundary || pfn) && frame!==true))
    throw new TypeError('Boundary and PFN reuse require frame binding');
  if (typeof alignedOrigin!=='boolean' || (alignedOrigin && !frame))
    throw new TypeError('Aligned origins require frame binding');
  if (typeof protect!=='boolean' || typeof room!=='boolean' || typeof small!=='boolean' ||
      (room && small)) throw new TypeError('Invalid admission policy');
  // Payload/entry limits are complementary for the two separate domains.
  if (typeof rebalance!=='boolean' || (rebalance && !room && !small))
    throw new TypeError('Rebalancing requires a partitioned memo');
  // In the aligned region trial, keep 4 MiB / 1024 entries for cold
  // declines. Normal region modules and snapshots share the balance.
  // The aggregate is unchanged. No translation changes its admission rules.
  const reserve=rebalance ? (alignedOrigin ? 1024 : 2048) : 4096;
  const reserveBytes=(rebalance ? (alignedOrigin ? 4 : 8) : 16)*1024*1024;
  const maxEntries=room ? 16384-reserve : small ? reserve : MAX_ENTRIES;
  const maxBytes=room ? 64*1024*1024-reserveBytes : small ? reserveBytes : MAX_BYTES;
  // A second process scans the same working set in almost the same order.
  // Keep proven hits separate from first-use blocks to avoid evicting the
  // next process's hot set before reaching it. Both queues share one budget.
  const buckets=new Map(), lru=new Map(), hot=new Map();
  // Direct hits carry no mutable view of the cached module. Only this memo
  // can copy or compare it, and only while the entry is still resident.
  const directEntries=alignedOrigin ? new WeakMap() : null;
  const setBytes=Uint8Array.prototype.set;
  // Diagnostic references only; never consulted for lookup or admission.
  // One reference per resident, indexed by page offset and first byte.
  const shapes=storeShapeStats ? new Map() : null;
  const shapeCounts=storeShapeStats ? {stores:0,unseenOffset:0,sameBytesAndConfig:0,
    sameBytesAndConfigOtherPC:0,sameConsumedDifferentWindow:0,
    sameBytesDifferentConsumed:0,sameBytesDifferentConfig:0,sameConsumedDifferentConfig:0,
    limitDiff:0,pagesDiff:0,differentPrefix:0,samePrefixDifferentBytes:0,
    samePrefixDifferentWindow:0,truncated:0,candidates:0,comparedBytes:0} : null;
  function indexShape(entry,limit,pages) {
    const offset=Number(entry.pc&4095n), first=entry.code[0];
    let byFirst=shapes.get(offset);
    if (!byFirst) { byFirst=new Map(); shapes.set(offset,byFirst); }
    let entries=byFirst.get(first);
    if (!entries) { entries=new Set(); byFirst.set(first,entries); }
    entries.add(entry);
    entry.shapeLimit=limit; entry.shapePages=pages;
  }
  function unindexShape(entry) {
    const offset=Number(entry.pc&4095n), first=entry.code[0], byFirst=shapes.get(offset);
    const entries=byFirst?.get(first);
    if (!entries?.delete(entry)) return;
    if (!entries.size) byFirst.delete(first);
    if (!byFirst.size) shapes.delete(offset);
  }
  // Count stores with at least one observed candidate of each shape. Categories
  // can overlap; they are not candidate counts. Compare against the resident
  // set before this admission evicts anything. Truncation means absence of a
  // positive category is inconclusive, never evidence of no matching candidate.
  function observeShape(pc,code,limit,pages,consumed) {
    const byFirst=shapes.get(Number(pc&4095n)), entries=byFirst?.get(code[0]);
    const seen=new Set();
    if (!byFirst) seen.add('unseenOffset');
    else if (!entries || byFirst.size>1) seen.add('differentPrefix');
    if (entries) {
      let candidates=0, budget=SHAPE_COMPARE_BYTES;
      for (const entry of entries) {
        const common=Math.min(code.length,entry.code.length);
        if (candidates>=SHAPE_CANDIDATES || common>budget) { seen.add('truncated'); break; }
        ++candidates; ++shapeCounts.candidates;
        let n=0;
        while (n<common && code[n]===entry.code[n]) ++n;
        // Charge the actual comparisons, including a mismatching byte.
        const compared=n<common ? n+1 : n;
        budget-=compared; shapeCounts.comparedBytes+=compared;
        if (n<Math.min(8,common)) { seen.add('differentPrefix'); continue; }
        const full=code.length===entry.code.length && n===common;
        const sameConsumed=consumed===entry.consumed && n>=consumed;
        const sameConfig=limit===entry.shapeLimit && pages===entry.shapePages;
        if (full && sameConfig) {
          seen.add('sameBytesAndConfig');
          if (pc!==entry.pc) seen.add('sameBytesAndConfigOtherPC');
        }
        if (full && !sameConfig) seen.add('sameBytesDifferentConfig');
        if (sameConsumed && code.length!==entry.code.length) {
          if (sameConfig) seen.add('sameConsumedDifferentWindow');
        }
        if (sameConsumed && !sameConfig) seen.add('sameConsumedDifferentConfig');
        if ((full || sameConsumed) && !sameConfig) {
          if (limit!==entry.shapeLimit) seen.add('limitDiff');
          if (pages!==entry.shapePages) seen.add('pagesDiff');
        }
        if (full && consumed!==entry.consumed) seen.add('sameBytesDifferentConsumed');
        if (n<common) seen.add('samePrefixDifferentBytes');
        else if (code.length!==entry.code.length) seen.add('samePrefixDifferentWindow');
      }
    }
    ++shapeCounts.stores;
    for (const key of seen) ++shapeCounts[key];
  }
  let hotBytes=0;
  function detach(entry) {
    if (hot.delete(entry)) hotBytes-=entry.size;
    else return lru.delete(entry);
    return true;
  }
  let held=0, blocked=0;
  const counts={lookups:0,hits:0,samePC:0,moved:0,misses:0,blockedMisses:0,
    remembers:0,stored:0,duplicates:0,rejected:0,conflicts:0,evictions:0,
    bucketEvictions:0,clears:0};
  function remove(entry) {
    if (!detach(entry)) return;
    if (shapes && !entry.blocked) unindexShape(entry);
    held-=entry.size;
    if (entry.blocked) --blocked;
    const bucket=buckets.get(entry.key);
    const index=bucket.indexOf(entry);
    if (index!==-1) bucket.splice(index,1);
    if (!bucket.length) buckets.delete(entry.key);
  }
  function touch(entry,hit=false) {
    const keep=protect && (hit || hot.has(entry)) && !entry.blocked;
    detach(entry);
    if (!keep) { lru.set(entry,true); return; }
    hot.set(entry,true);
    hotBytes+=entry.size;
    while (hot.size>maxEntries*7/8 || hotBytes>maxBytes*7/8) {
      const demoted=hot.keys().next().value;
      detach(demoted);
      lru.set(demoted,true);
    }
  }
  function find(bucket,bytes,pc) {
    if (bucket) for (const entry of bucket) {
      // Check the producer's offset even if the bucket key already includes it.
      // Aligned-origin code may move between pages, never within a page.
      if (entry.offsets && (entry.pc&4095n)!==(pc&4095n)) continue;
      if (sameBytes(entry.code,bytes)) return entry;
    }
    return null;
  }
  function remember(pc,bytes,limit,pages,result,consumed,alignedCertified=false,alignedOffsets=null) {
    ++counts.remembers;
    const reject=()=>{ ++counts.rejected; return false; };
    if (!request(pc,bytes,limit,pages,boundary) || (frame && (pc<=0n || pc>=(1n<<47n))) ||
        !result || !byteView(result.block) ||
        result.block.length>MAX_BYTES || !Number.isSafeInteger(consumed) ||
        consumed<1 || consumed>bytes.length) return reject();
    if (boundary && isBoundaryJitRequest(pc,bytes,limit) &&
        (result.telemetry?.decoded!==1 || consumed<=4096-Number(pc&4095n) ||
         result.coldDeclined!==undefined || result.coldIR!==undefined ||
         result.needPage!==undefined || result.needBranchPage!==undefined)) return reject();
    const bits=pcBits(pc), frameField=pcField(result.block,bits,frame);
    // wafex.ap is a distinct ABI: its trailer alone is not a compiler proof.
    const alignedField=alignedOrigin && alignedCertified===true ? pcField(result.block,bits,true,true) : -1;
    const field=frameField>=0 ? frameField : alignedField;
    if (field<0 || (alignedField>=0 && !isPfnJitRequest(pc,bytes,limit,pages))) return reject();
    const offsets=alignedField>=0 ? alignedOffsets : null;
    if (alignedField>=0 && (!Array.isArray(offsets) || offsets.length<2 || offsets.length>256 ||
        offsets[0]!==0 || offsets.some((x,i)=>!Number.isSafeInteger(x) || x<0 || x>=consumed ||
          Number(bits&4095n)+x>=4096 || (i>0 && x<=offsets[i-1])))) return reject();
    const meta=metadataBytes(result,limit);
    if (!meta) return reject();
    const key=bucketKey(bits,bytes,limit,pages);
    let bucket=buckets.get(key), entry=find(bucket,bytes,bits);
    if (entry) {
      if (entry.blocked) return reject();
      // Detect observed violations of the producer's relocation contract.
      // Keep a bounded negative entry so this exact input cannot be relearned
      // until eviction/clear. Metadata such as request counters may differ.
      if (entry.consumed!==consumed || entry.decoded!==result.telemetry.decoded ||
          (frame && !sameBytes(entry.meta,meta)) ||
          (!!entry.offsets!==!!offsets) ||
          (offsets && (entry.offsets.length!==offsets.length || entry.offsets.some((x,i)=>x!==offsets[i]))) ||
          entry.block.length!==result.block.length ||
          !sameBytes(entry.block,result.block,entry.block.length-8)) {
        if (shapes) unindexShape(entry);
        detach(entry);
        held-=entry.size-entry.code.length;
        entry.size=entry.code.length;
        entry.block=null; entry.meta=null; entry.offsets=null; entry.blocked=true; entry.pfnCertified=false;
        ++blocked; ++counts.conflicts;
        touch(entry);
        return reject();
      }
      ++counts.duplicates;
      touch(entry);
      return true;
    }
    const size=bytes.length+result.block.length+meta.length+(offsets ? offsets.length*4 : 0);
    if (size>maxBytes) return reject();
    if (shapes) observeShape(bits,bytes,limit,pages,consumed);
    while (lru.size+hot.size>=maxEntries || held+size>maxBytes) {
      remove((lru.size ? lru : hot).keys().next().value); ++counts.evictions;
    }
    bucket=buckets.get(key);
    if (bucket && bucket.length>=MAX_BUCKET) {
      remove(bucket[0]); ++counts.evictions; ++counts.bucketEvictions;
      bucket=buckets.get(key);
    }
    if (!bucket) { bucket=[]; buckets.set(key,bucket); }
    entry={key,pc:bits,field,consumed,decoded:result.telemetry.decoded,size,
      code:new Uint8Array(bytes),block:new Uint8Array(result.block),meta,
      offsets:offsets ? Uint32Array.from(offsets) : null,blocked:false};
    if (shapes) indexShape(entry,limit,pages);
    bucket.push(entry); lru.set(entry,true); held+=size; ++counts.stored;
    return true;
  }
  function lookup(pc,bytes,limit,pages,directAligned=false) {
    ++counts.lookups;
    if (request(pc,bytes,limit,pages,boundary) && (!frame || (pc>0n && pc<(1n<<47n)))) {
      const bits=pcBits(pc), entry=find(buckets.get(bucketKey(bits,bytes,limit,pages)),bytes,bits);
      if (entry?.blocked) ++counts.blockedMisses;
      else if (entry) {
        const direct=!!entry.offsets && directAligned && !!directEntries;
        const meta=JSON.parse(decoder.decode(entry.meta));
        let block;
        if (!direct) {
          block=new Uint8Array(entry.block);
          // Ordinary fp/pc keep their existing requested-PC trailer. ap keeps
          // the compiler's original PC; its live RIP supplies the destination.
          if (!entry.offsets) new DataView(block.buffer).setBigUint64(entry.field,bits,true);
        }
        touch(entry,true); ++counts.hits;
        const moved=bits!==entry.pc;
        if (moved) ++counts.moved; else ++counts.samePC;
        const hit={result:direct ? meta : {block,...meta},consumed:entry.consumed,moved,
          ...(frame ? {sourcePC:entry.offsets ? entry.pc : bits} : {}),
          ...(entry.offsets ? {alignedRequest:{pc:bits,originPC:entry.pc,bytes,limit,pages},
            alignedOffsets:Array.from(entry.offsets)} : {}),
          ...(pfn ? {pfnCertified:entry.pfnCertified===true} : {})};
        if (direct) { hit.blockLength=entry.block.length; directEntries.set(hit,entry); }
        return hit;
      }
    }
    ++counts.misses;
    return null;
  }
  function liveAligned(hit,pc) {
    const entry=directEntries?.get(hit), r=hit?.alignedRequest;
    return entry && entry.offsets && entry.block && !entry.blocked &&
      (lru.has(entry) || hot.has(entry)) && typeof pc==='bigint' && r?.pc===pc &&
      r.originPC===entry.pc && (pc&4095n)===(entry.pc&4095n) ? entry : null;
  }
  function copyAligned(hit,pc,target) {
    const entry=liveAligned(hit,pc);
    if (!entry || !(target instanceof Uint8Array) || target.byteLength!==entry.block.length) return false;
    setBytes.call(target,entry.block);
    return true;
  }
  function matchesAligned(hit,pc,fresh) {
    const entry=liveAligned(hit,pc);
    return !!entry && matchesJitBlock(fresh,entry.block,pc,entry.pc,true,true);
  }
  // Called only after a fresh normal JIT result passed the compiler proof and
  // was successfully copied. true certifies a resident entry, null means no
  // resident entry, false rejects a conflict or invalid result.
  function certify(pc,bytes,limit,pages,result,consumed) {
    if (!pfn || !isPfnJitRequest(pc,bytes,limit,pages) ||
        !isPfnFrameBlock(result?.block,pc) || result.coldDeclined!==undefined ||
        result.coldIR!==undefined || result.needPage!==undefined || result.needBranchPage!==undefined)
      return false;
    const bits=pcBits(pc), entry=find(buckets.get(bucketKey(bits,bytes,limit,pages)),bytes,bits);
    if (!entry) return null;
    if (entry.blocked || entry.offsets || entry.consumed!==consumed ||
        entry.decoded!==result.telemetry?.decoded || entry.block.length!==result.block.length ||
        !sameBytes(entry.block,result.block,entry.block.length-8)) return false;
    entry.pfnCertified=true;
    return true;
  }
  function clear() {
    buckets.clear(); lru.clear(); hot.clear(); shapes?.clear(); hotBytes=0; held=0; blocked=0; ++counts.clears;
  }
  function snapshot() {
    // bytes counts retained code, Wasm and encoded metadata payloads. Map and
    // object overhead is separately bounded by maxEntries and maxBucket.
    return {...counts,entries:lru.size+hot.size,bytes:held,blockedEntries:blocked,
      maxEntries,maxBytes,hotEntries:hot.size,hotBytes,
      ...(shapeCounts ? {storeShapes:{...shapeCounts}} : {})};
  }
  return {remember,lookup,clear,snapshot,...(alignedOrigin ? {copyAligned,matchesAligned} : {}),
    ...(pfn ? {certify} : {})};
}
