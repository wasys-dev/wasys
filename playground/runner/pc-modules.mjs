// SPDX-License-Identifier: MIT
// Per execution host. Retain only compiled code, never the import object,
// memory, instance, slot, authorization or address-space identity.
export function pcModules() {
  const header = [0,17,8,119,97,102,101,120,46,112,99];
  const capacity = 24576, maxBytes = 64*1024*1024;
  const index = new Map();
  let hits=0, moved=0, misses=0, plain=0, held=0, evictions=0, closed=false;
  function compile(bytes) {
    if (closed) throw Error('Closed PC module cache');
    const n = bytes.length-19;
    if (n<8 || bytes[n]!==0 || !header.every((b,i)=>bytes[n+i]===b)) {
      ++plain;
      return {compiled:new WebAssembly.Module(bytes)};
    }
    const base = new DataView(bytes.buffer,bytes.byteOffset+n+11,8).getBigUint64(0,true);
    if (base===0n || base>=1n<<47n) throw Error('Invalid entry binding');
    let hash = 2166136261;
    for (let i=0;i<n;++i) hash=Math.imul(hash^bytes[i],16777619);
    const prior=index.get(hash);
    if (prior && prior.bytes.length===n) {
      let i=0;
      while (i<n && bytes[i]===prior.bytes[i]) ++i;
      if (i===n) {
        ++hits;
        if (prior.base!==base) ++moved;
        return {compiled:prior.compiled,base};
      }
    }
    ++misses;
    const copy=bytes.slice(0,n);
    const compiled=new WebAssembly.Module(copy);
    if (!prior && n<=maxBytes && (globalThis.fifoModules || (index.size<capacity && held+n<=maxBytes))) {
      while (index.size>=capacity || held+n>maxBytes) {
        const first=index.keys().next().value;
        held-=index.get(first).bytes.length;
        index.delete(first);
        ++evictions;
      }
      index.set(hash,{compiled,bytes:copy,base});
      held+=n;
    }
    return {compiled,base};
  }
  function close() {
    index.clear();
    held=0;
    closed=true;
  }
  return {compile,close,stats:()=>({hits,moved,misses,plain,held,entries:index.size,evictions,closed})};
}
