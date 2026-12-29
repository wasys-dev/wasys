// SPDX-License-Identifier: MIT
// Disposable single-Worker diagnostic. The slot host validates the unmodified
// compiler output. Only the selected generated bodies get a counted twin.
// Never use the latency of an instrumented launch as a performance result.
const twins=new WeakMap();
const entry=new WebAssembly.Global({value:'i64',mutable:true},0n);
const helper=new WebAssembly.Global({value:'i64',mutable:true},0n);
// Addresses are never exported. Private helper state is reset at each
// block entry and each real fallback. Count first and second distinct MRU
// hits separately. This only measures locality; it authorizes no access.
const counter=()=>new WebAssembly.Global({value:'i64',mutable:true},0n);
const prev=counter(), prev2=counter(), near=counter(), second=counter();
const exact=counter(), adjacent=counter(), a=counter(), b=counter();
const bag={_e:entry,_h:helper,_a:prev,_b:prev2,_n:near,_s:second,_x:exact,_y:adjacent,_p:a,_q:b};
function forget(){prev.value=-1n;prev2.value=-1n;}
let modules=0, fallbacks=0, links=0;
globalThis.hotEdges=(reset=false)=>{
  if(reset){entry.value=0n;helper.value=0n;near.value=second.value=exact.value=adjacent.value=0n;forget();fallbacks=0;}
  return {modules,links,entries:Number(entry.value),loads:Number(helper.value),mru1:Number(near.value),mru2Only:Number(second.value),sameAddress:Number(exact.value),within64:Number(adjacent.value),fallbacks};
};

function leb(n) {
  const a=[];
  do {a.push((n&127)|(n>=128?128:0)); n>>>=7;} while(n);
  return a;
}
function twin(bytes, original) {
  const imports=WebAssembly.Module.imports(original);
  const names=imports.filter(i=>i.kind==='function').map(i=>i.name).sort();
  if(names.join(',')!=='WafexMemoryLoad,WafexResolveTailTarget') return;
  const g=imports.filter(i=>i.kind==='global').length;
  const out=[...bytes.subarray(0,8)];
  let i=8,matched=false;
  function read() {
    let n=0;
    for(let j=0;j<5 && i<bytes.length;j++){
      const b=bytes[i++]; n+=(b&127)*2**(j*7);
      if(!(b&128))return n;
    }
    throw Error('bad LEB in generated module');
  }
  while(i<bytes.length) {
    const id=bytes[i++],len=read(),end=i+len;
    if(id===6)return; // never renumber defined globals
    let payload=bytes.subarray(i,end);
    if(id===2) {
      const n=read();
      const countImport=c=>[3,101,110,118,2,95,c,3,0x7e,1]; // env._e / env._h
      const extras=Object.keys(bag).flatMap(key=>countImport(key.charCodeAt(1)));
      payload=[...leb(n+Object.keys(bag).length),...bytes.subarray(i,end),...extras];
    } else if(id===10) {
      if(read()!==2)return;
      payload=[2];
      for(let j=0;j<2;j++){
        const size=read(),start=i,stop=start+size;
        if(size!==(j===0?793:115))return;
        const groups=read();
        for(let k=0;k<groups;k++){
          read();
          if(![0x7f,0x7e,0x7d,0x7c,0x7b].includes(bytes[i++]))return;
        }
        // Preserve the original operand stack. Imported globals are private
        // to this instrumented Worker, independent of guest memory.
        const get=x=>[0x23,...leb(g+x)],set=x=>[0x24,...leb(g+x)];
        const inc=x=>[...get(x),0x42,1,0x7c,...set(x)];
        // FastMem Load64 address is the first i64 argument. i64.shr_u 12.
        const page=[0x20,0,0x42,12,0x88];
        const bump=j===0?[...inc(0),0x42,127,...set(2),0x42,127,...set(3)]:[
          ...inc(1),...page,...get(2),0x51,0x04,0x40,
            ...inc(4),0x20,0,...set(8),
          0x05,
            ...page,...get(3),0x51,0x04,0x40,...inc(5),
              0x20,0,...get(9),0x51,0x04,0x40,...inc(6),0x0b,
              // Unsigned (current - previous + 63) <= 126 iff |delta| < 64.
              0x20,0,...get(9),0x7d,0x42,63,0x7c,0x42,254,0,0x58,0x04,0x40,...inc(7),0x0b,
            0x0b,
            ...get(8),...set(9),0x20,0,...set(8),
            ...get(2),...set(3),...page,...set(2),
          0x0b,
        ];
        payload.push(...leb(size+bump.length),...bytes.subarray(start,i),...bump,...bytes.subarray(i,stop));
        i=stop;
      }
      matched=true;
    }
    out.push(id,...leb(payload.length),...payload);
    i=end;
  }
  if(matched)return new WebAssembly.Module(Uint8Array.from(out));
}
export function observeModule(bytes) {
  const original=new WebAssembly.Module(bytes);
  if(bytes.byteLength===1067) {
    const observed=twin(bytes,original);
    if(observed){twins.set(original,observed);modules++;}
  }
  return original;
}
export function observeInstance(mod,imports) {
  const counted=twins.get(mod);
  if(!counted)return new WebAssembly.Instance(mod,imports);
  links++;
  const slow=imports.env.WafexMemoryLoad;
  const env={...imports.env,...bag,
    WafexMemoryLoad(...args){fallbacks++;forget();return slow(...args);}};
  return new WebAssembly.Instance(counted,{...imports,env});
}
