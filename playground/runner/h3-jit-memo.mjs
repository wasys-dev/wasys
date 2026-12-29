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
const NAME=[119,97,102,101,120,46,112,99]; // wafex.pc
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
function request(pc,bytes,limit,pages) {
  const bits=pcBits(pc);
  return bits!==null && byteView(bytes) && bytes.length>0 &&
    bytes.length<=4096-Number(bits&4095n) &&
    Number.isSafeInteger(limit) && limit>0 && limit<=256 &&
    Number.isSafeInteger(pages) && pages>0 && pages<=262144;
}
const LITTLE_ENDIAN=new Uint8Array(Uint32Array.of(1).buffer)[0]===1;
function prefixWord(bytes,i) {
  return (bytes[i] | (bytes[i+1]<<8) | (bytes[i+2]<<16) | (bytes[i+3]<<24))>>>0;
}
function shortWord(bytes,i) {
  let word=0;
  for (let j=0;j<4 && i+j<bytes.length;++j) word|=bytes[i+j]<<(8*j);
  return word>>>0;
}
function bucketKey(pc,bytes,limit,pages) {
  // Hashes are hints; find() checks every request field and byte.
  let h=Math.imul(Number(pc&4095n)^0x9e3779b9,0x85ebca6b);
  h=Math.imul(h^limit,0xc2b2ae35);
  h=Math.imul(h^pages,0x27d4eb2d);
  h=Math.imul(h^bytes.length,0x165667b1);
  const a=bytes.length>=4 ? prefixWord(bytes,0) : shortWord(bytes,0);
  const b=bytes.length>=8 ? prefixWord(bytes,4) : shortWord(bytes,4);
  h=Math.imul(h^a,0x85ebca6b);
  h=Math.imul(h^b,0xc2b2ae35);
  return (h^(h>>>16))>>>0;
}
function nativeWord(bytes,i) {
  return LITTLE_ENDIAN ? prefixWord(bytes,i) :
    ((bytes[i]<<24)|(bytes[i+1]<<16)|(bytes[i+2]<<8)|bytes[i+3])>>>0;
}
function sameCode(entry,bytes) {
  if (entry.code.length!==bytes.length) return false;
  let i=0;
  for (let w=0;w<entry.words.length;++w,i+=4)
    if (entry.words[w]!==nativeWord(bytes,i)) return false;
  for (;i<bytes.length;++i) if (entry.code[i]!==bytes[i]) return false;
  return true;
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
function pcField(block,pc) {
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
      let match=name.value===NAME.length;
      if (match) for (let i=0;i<NAME.length;++i)
        if (block[name.next+i]!==NAME[i]) { match=false; break; }
      if (match) {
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
    return bytes.length<=MAX_METADATA ? {
      bytes,simple:json==='{"telemetry":{"decoded":'+result.telemetry.decoded+'}}'
    } : null;
  } catch { return null; }
}

export function createJitMemo() {
  const buckets=new Map(), lru=new Map();
  let held=0, blocked=0;
  const counts={lookups:0,hits:0,samePC:0,moved:0,misses:0,blockedMisses:0,
    remembers:0,stored:0,duplicates:0,rejected:0,conflicts:0,evictions:0,
    bucketEvictions:0,clears:0,directWrites:0,directBytes:0,adoptedInputs:0};
  function remove(entry) {
    if (!lru.delete(entry)) return;
    held-=entry.size;
    if (entry.blocked) --blocked;
    const bucket=buckets.get(entry.key);
    const index=bucket.indexOf(entry);
    if (index!==-1) bucket.splice(index,1);
    if (!bucket.length) buckets.delete(entry.key);
  }
  function touch(entry) { lru.delete(entry); lru.set(entry,true); }
  function find(bucket,bytes,off,limit,pages) {
    if (bucket) for (const entry of bucket)
      if (entry.off===off && entry.limit===limit && entry.pages===pages &&
          sameCode(entry,bytes)) return entry;
    return null;
  }
  function rememberImpl(pc,bytes,limit,pages,result,consumed,owned) {
    ++counts.remembers;
    const reject=()=>{ ++counts.rejected; return false; };
    if (!request(pc,bytes,limit,pages) || !result || !byteView(result.block) ||
        result.block.length>MAX_BYTES || !Number.isSafeInteger(consumed) ||
        consumed<1 || consumed>bytes.length) return reject();
    const bits=pcBits(pc), field=pcField(result.block,bits);
    if (field<0) return reject();
    const metadata=metadataBytes(result,limit);
    if (!metadata) return reject();
    const meta=metadata.bytes, off=Number(bits&4095n);
    const key=bucketKey(bits,bytes,limit,pages);
    let bucket=buckets.get(key), entry=find(bucket,bytes,off,limit,pages);
    if (entry) {
      if (entry.blocked) return reject();
      // Detect observed violations of the producer's relocation contract.
      // Keep a bounded negative entry so this exact input cannot be relearned
      // until eviction/clear. Metadata such as request counters may differ.
      if (entry.consumed!==consumed || entry.decoded!==result.telemetry.decoded ||
          entry.block.length!==result.block.length ||
          !sameBytes(entry.block,result.block,entry.block.length-8)) {
        held-=entry.size-entry.code.length;
        entry.size=entry.code.length;
        entry.block=null; entry.meta=null; entry.blocked=true;
        ++blocked; ++counts.conflicts;
        touch(entry);
        return reject();
      }
      ++counts.duplicates;
      touch(entry);
      return true;
    }
    const size=bytes.length+result.block.length+meta.length;
    if (size>MAX_BYTES) return reject();
    while (lru.size>=MAX_ENTRIES || held+size>MAX_BYTES) {
      remove(lru.keys().next().value); ++counts.evictions;
    }
    bucket=buckets.get(key);
    if (bucket && bucket.length>=MAX_BUCKET) {
      remove(bucket[0]); ++counts.evictions; ++counts.bucketEvictions;
      bucket=buckets.get(key);
    }
    if (!bucket) { bucket=[]; buckets.set(key,bucket); }
    // Only a private, fixed-size bridge snapshot may be transferred.
    const adopt=owned && bytes.constructor===Uint8Array && bytes.byteOffset===0 &&
      bytes.byteLength===bytes.buffer.byteLength && !bytes.buffer.resizable;
    const code=adopt ? bytes : new Uint8Array(bytes);
    entry={key,pc:bits,off,limit,pages,field,consumed,decoded:result.telemetry.decoded,size,
      code,words:new Uint32Array(code.buffer,0,Math.floor(code.length/4)),
      block:new Uint8Array(result.block),meta:metadata.simple ? null : meta,
      coldDeclined:result.coldDeclined===true,blocked:false};
    if (adopt) ++counts.adoptedInputs;
    bucket.push(entry); lru.set(entry,true); held+=size; ++counts.stored;
    return true;
  }
  function match(pc,bytes,limit,pages) {
    ++counts.lookups;
    if (request(pc,bytes,limit,pages)) {
      const bits=pcBits(pc), off=Number(bits&4095n);
      const entry=find(buckets.get(bucketKey(bits,bytes,limit,pages)),bytes,off,limit,pages);
      if (entry?.blocked) ++counts.blockedMisses;
      else if (entry) return entry;
    }
    ++counts.misses;
    return null;
  }
  function hit(entry,bits) {
    touch(entry); ++counts.hits;
    const moved=bits!==entry.pc;
    if (moved) ++counts.moved; else ++counts.samePC;
    return moved;
  }
  function materialize(entry,bits) {
    const block=new Uint8Array(entry.block);
    if (bits!==entry.pc) new DataView(block.buffer).setBigUint64(entry.field,bits,true);
    const meta=entry.meta===null ? {telemetry:{decoded:entry.decoded}} :
      JSON.parse(decoder.decode(entry.meta));
    const moved=hit(entry,bits);
    return {result:{block,...meta},consumed:entry.consumed,moved};
  }
  function lookup(pc,bytes,limit,pages) {
    const entry=match(pc,bytes,limit,pages);
    return entry ? materialize(entry,pcBits(pc)) : null;
  }
  // Short outputs and unexpected cold metadata return an ordinary hit for
  // the existing fallback/verification path. No JSON is parsed on replay.
  function replayInto(pc,bytes,limit,pages,buffer,offset,capacity,requireCold=false) {
    const entry=match(pc,bytes,limit,pages);
    if (!entry) return null;
    const bits=pcBits(pc);
    if (entry.block.length>capacity || (requireCold && !entry.coldDeclined))
      return materialize(entry,bits);
    const out=new Uint8Array(buffer,offset,entry.block.length);
    out.set(entry.block);
    if (bits!==entry.pc)
      new DataView(out.buffer,out.byteOffset,out.byteLength).setBigUint64(entry.field,bits,true);
    const moved=hit(entry,bits);
    ++counts.directWrites; counts.directBytes+=out.length;
    return {written:out.length,decoded:entry.decoded,consumed:entry.consumed,moved};
  }
  function remember(pc,bytes,limit,pages,result,consumed) {
    return rememberImpl(pc,bytes,limit,pages,result,consumed,false);
  }
  // The bridge relinquishes its private snapshot on success.
  function rememberOwned(pc,bytes,limit,pages,result,consumed) {
    return rememberImpl(pc,bytes,limit,pages,result,consumed,true);
  }
  function clear() {
    buckets.clear(); lru.clear(); held=0; blocked=0; ++counts.clears;
  }
  function snapshot() {
    // bytes counts retained code, Wasm and encoded metadata payloads. Map and
    // object overhead is separately bounded by maxEntries and maxBucket.
    return {...counts,entries:lru.size,bytes:held,blockedEntries:blocked,
      maxEntries:MAX_ENTRIES,maxBytes:MAX_BYTES};
  }
  return {remember,rememberOwned,lookup,replayInto,clear,snapshot};
}
