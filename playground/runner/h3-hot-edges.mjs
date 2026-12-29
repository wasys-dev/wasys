// SPDX-License-Identifier: MIT
// Disposable single-Worker diagnostic. The slot host validates the unmodified
// compiler output. Only the selected generated bodies get a counted twin.
// Never use the latency of an instrumented launch as a performance result.
const twins=new WeakMap();
const entry=new WebAssembly.Global({value:'i64',mutable:true},0n);
const helper=new WebAssembly.Global({value:'i64',mutable:true},0n);
let modules=0, fallbacks=0, links=0;
globalThis.hotEdges=(reset=false)=>{
  if(reset){entry.value=0n;helper.value=0n;fallbacks=0;}
  return {modules,links,entries:Number(entry.value),loads:Number(helper.value),fallbacks};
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
      payload=[...leb(n+2),...bytes.subarray(i,end),...countImport(101),...countImport(104)];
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
        const bump=[0x23,...leb(g+j),0x42,1,0x7c,0x24,...leb(g+j)];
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
  const env={...imports.env,_e:entry,_h:helper,
    WafexMemoryLoad(...args){fallbacks++;return slow(...args);}};
  return new WebAssembly.Instance(counted,{...imports,env});
}
