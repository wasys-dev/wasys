// SPDX-License-Identifier: MIT
// Diagnostic only. Sample the dedicated Linux worker, then identify sampled
// Wasm scripts by exact SHA-256 of CDP's bytecode. Never print source or code.
import {strict as assert} from 'node:assert';
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';

const MAX_SCRIPTS=512, MAX_ROWS=32, MAX_SCRIPT_BYTES=32*1024*1024, MAX_FETCH_BYTES=96*1024*1024;
const short=s=>String(s??'').slice(0,120);
// Identify the exported block and local helpers by function index. Do not
// assume a fixed import count or associate unrelated modules by symbol name.
function runIndex(bytes) {
  let i=8;
  function leb() {
    let n=0;
    for (let shift=0;shift<=28 && i<bytes.length;shift+=7) {
      const b=bytes[i++]; n+=(b&127)*2**shift;
      if (!(b&128)) return n;
    }
    throw Error('Malformed module index');
  }
  while(i<bytes.length) {
    const section=bytes[i++], size=leb(), end=i+size;
    if(end>bytes.length) throw Error('Truncated module');
    if(section===7) {
      const count=leb();
      for(let j=0;j<count;j++){
        const n=leb(), name=bytes.toString('utf8',i,i+n); i+=n;
        const kind=bytes[i++], idx=leb();
        if(kind===0 && name==='run')return idx;
      }
    }
    i=end;
  }
  return null;
}
function describe(bytes) {
  try {
    const module=new WebAssembly.Module(bytes);
    const imports=WebAssembly.Module.imports(module), exports=WebAssembly.Module.exports(module);
    const kind=exports.some(e=>e.name.startsWith('kwfex_abi10_')) ? 'kernel' :
      exports.some(e=>e.name==='WafexCompileSnapshot') ? 'compiler' : 'other';
    return {kind,runIndex:runIndex(bytes),importCount:imports.length,exportCount:exports.length,
      importedFunctions:imports.filter(i=>i.kind==='function').length,
      imports:imports.slice(0,16).map(i=>[short(i.module),short(i.name),i.kind]),
      exports:exports.slice(0,16).map(e=>[short(e.name),e.kind])};
  } catch {
    // Chrome may support a Wasm feature unavailable in the CI Node version.
    return {kind:'unknown',reflection:'unsupported'};
  }
}
function libraryCandidates(pcs,maps) {
  const result=[];
  for (const hex of pcs) {
    const pc=BigInt('0x'+hex);
    for (const [start,end,offset,name] of maps) {
      const lo=BigInt('0x'+start), hi=BigInt('0x'+end);
      if (pc>=lo && pc<hi) {
        result.push({pc:hex,library:short(name),fileOffset:(pc-lo+BigInt('0x'+offset)).toString(16)});
        break;
      }
    }
  }
  return result;
}

// Locate code bodies by binary offsets, not by a guessed function name.
// Disassembly offsets are relative to this same complete module.
function bodyRanges(bytes, importedFunctions) {
  let i=8;
  function leb(end=bytes.length) {
    let n=0;
    for (let shift=0;shift<=28 && i<end;shift+=7) {
      const b=bytes[i++]; n+=(b&127)*2**shift;
      if (!(b&128)) return n;
    }
    throw Error('Invalid Wasm body length');
  }
  while (i<bytes.length) {
    const id=bytes[i++], size=leb(), end=i+size;
    if (end>bytes.length) throw Error('Truncated Wasm section');
    if (id===10) {
      const count=leb(end), ranges=new Map();
      for (let n=0;n<count;++n) {
        const length=leb(end), start=i;
        if (length>end-start) throw Error('Truncated Wasm function');
        ranges.set(importedFunctions+n,[start,start+length]); i+=length;
      }
      if (i!==end) throw Error('Invalid Wasm code section');
      return ranges;
    }
    i=end;
  }
  return new Map();
}
function functionOps(chunk, ranges, functions) {
  if (!Array.isArray(chunk.bytecodeOffsets) || chunk.bytecodeOffsets.length!==chunk.lines.length)
    return;
  const selected=[];
  for (const f of functions) {
    const match=/^wasm-function\[(\d+)\]$/.exec(f.name);
    const range=match && ranges.get(Number(match[1]));
    if (!range) continue;
    selected.push({f,range});
  }
  for (let i=0;i<chunk.lines.length;++i) {
    const offset=chunk.bytecodeOffsets[i];
    const op=/^([a-z][a-z0-9._]*)(?:\s|$)/.exec(chunk.lines[i].trim())?.[1];
    if (!op || !Number.isSafeInteger(offset)) continue;
    for (const {f,range:[lo,hi]} of selected) {
      if (offset<lo || offset>=hi) continue;
      f.ops??={loads:0,stores:0,calls:0,other:0};
      if (/\.load(?:[0-9_]|$)/.test(op)) ++f.ops.loads;
      else if (/\.store(?:[0-9_]|$)/.test(op)) ++f.ops.stores;
      else if (/^(?:return_)?call(?:_|$)/.test(op)) ++f.ops.calls;
      else ++f.ops.other;
      break;
    }
  }
}

export async function profileHotWorker(browser,mode,label=mode) {
  const cdp=await browser.newBrowserCDPSession();
  const {targetInfos}=await cdp.send('Target.getTargets');
  const workers=targetInfos.filter(t=>t.type==='worker' && t.url.includes('/run/worker.mjs'));
  assert.equal(workers.length,1,'Expected one Linux runtime worker');
  const {sessionId}=await cdp.send('Target.attachToTarget',{targetId:workers[0].targetId,flatten:false});
  const scripts=new Map();
  const events=event=>{
    if (event.sessionId!==sessionId || !event.message.includes('"method":"Debugger.scriptParsed"')) return;
    const data=JSON.parse(event.message);
    if (data.method!=='Debugger.scriptParsed') return;
    const p=data.params;
    if ((p.scriptLanguage==='WebAssembly' || p.url?.startsWith('wasm:')) && scripts.size<65536)
      scripts.set(p.scriptId,{url:short(p.url),length:p.length,hash:short(p.hash)});
  };
  cdp.on('Target.receivedMessageFromTarget',events);
  let sequence=0;
  function call(method,params={}) {
    return new Promise((resolve,reject)=>{
      const id=++sequence;
      const answer=event=>{
        if (event.sessionId!==sessionId) return;
        const data=JSON.parse(event.message);
        if (data.id!==id) return;
        cleanup();
        if (data.error) reject(Error(method+' failed: '+short(data.error.message)));
        else resolve(data.result);
      };
      const cleanup=()=>{clearTimeout(timer);cdp.off('Target.receivedMessageFromTarget',answer);};
      const timer=setTimeout(()=>{cleanup();reject(Error('Worker CDP timeout: '+method));},60000);
      cdp.on('Target.receivedMessageFromTarget',answer);
      cdp.send('Target.sendMessageToTarget',{sessionId,message:JSON.stringify({id,method,params})})
        .catch(e=>{cleanup();reject(e);});
    });
  }
  async function evaluate(expression) {
    const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if (r.exceptionDetails) throw Error('Worker attribution evaluation failed: '+short(r.exceptionDetails.text));
    return r.result?.value;
  }
  try {
    await call('Profiler.enable');
    await call('Profiler.setSamplingInterval',{interval:1000});
  } catch (e) {
    cdp.off('Target.receivedMessageFromTarget',events);
    await cdp.send('Target.detachFromTarget',{sessionId}).catch(()=>{});
    await cdp.detach();
    throw e;
  }
  return {
    async start() {
      if (mode!=='upstream') assert.equal(await evaluate('globalThis.beginH3HotAttribution()'),true);
      await call('Profiler.start');
    },
    async stop(maps) {
      const {profile}=await call('Profiler.stop');
      // Keep the debugger off throughout the measured loop. The Python
      // process is paused at input() after HOTEND while scripts are resolved.
      await call('Debugger.enable');
      const registry=mode==='upstream'
        ? await evaluate('globalThis.finishUpstreamHotAttribution?.() ?? ({modules:[],counts:{available:false}})')
        : await evaluate('globalThis.finishH3HotAttribution()');
      assert.ok(registry?.modules && Array.isArray(registry.modules),'Missing Wasm registry');
      const byHash=new Map(registry.modules.map(m=>[m.sha256,m]));
      const fixed=new Map();
      const assets=mode==='upstream' ? [['dist/upstream32.wasm','kernel-wasm']] :
        [['dist/h3-kernel.wasm','kernel-wasm'],['dist/h3-compiler.wasm','compiler-wasm']];
      for (const [path,kind] of assets) {
        const bytes=await readFile(path);
        fixed.set(createHash('sha256').update(bytes).digest('hex'),kind);
      }
      const cpu=new Map();
      function addCpu(name,samples,us) {
        let c=cpu.get(name);
        if (!c) { c={name,samples:0,us:0}; cpu.set(name,c); }
        c.samples+=samples; c.us+=us;
      }
      const frames=new Map(profile.nodes.map(n=>[n.id,n.callFrame]));
      const groups=new Map();
      let wasmSamples=0;
      for (let i=0;i<profile.samples.length;++i) {
        const f=frames.get(profile.samples[i]);
        const us=profile.timeDeltas?.[i]??0;
        if (!f || (!f.url?.startsWith('wasm:') && !scripts.has(f.scriptId))) {
          addCpu(!f ? 'other' : f.url?.includes('/run/worker.mjs') ? 'worker-js' :
            f.url ? 'js-other' : 'other',1,us);
          continue;
        }
        ++wasmSamples;
        let g=groups.get(f.scriptId);
        if (!g) {
          g={id:f.scriptId,url:short(f.url),samples:0,us:0,functions:new Map()};
          groups.set(f.scriptId,g);
        }
        const fn=short(f.functionName)||'<anonymous>';
        ++g.samples; g.us+=us;
        const v=g.functions.get(fn)??{name:fn,samples:0,us:0};
        ++v.samples; v.us+=us; g.functions.set(fn,v);
      }
      assert.ok(profile.samples.length>0,'No Worker CPU samples');
      const top=[...groups.values()].sort((a,b)=>b.us-a.us || b.samples-a.samples).slice(0,MAX_SCRIPTS);
      let fetched=0,resolved=0,matched=0;
      const rows=[], interfaces=new Map();
      for (const g of top) {
        const row={scriptId:g.id,url:g.url,samples:g.samples,us:g.us,
          functions:[...g.functions.values()].sort((a,b)=>b.us-a.us || b.samples-a.samples).slice(0,6)};
        const known=scripts.get(g.id);
        if ((known?.length??0)>MAX_SCRIPT_BYTES || fetched>=MAX_FETCH_BYTES) {
          row.status='size-limit'; row.category='wasm-unknown'; rows.push(row); continue;
        }
        let code;
        try {
          let source=await call('Debugger.getScriptSource',{scriptId:g.id});
          if (!source.bytecode) source=await call('Debugger.getWasmBytecode',{scriptId:g.id});
          if (source.bytecode) code=Buffer.from(source.bytecode,'base64');
        } catch { /* CDP can discard a collected script. */ }
        if (!code || code.length>MAX_SCRIPT_BYTES || fetched+code.length>MAX_FETCH_BYTES ||
            code.length<8 || code[0]!==0 || code[1]!==97 || code[2]!==115 || code[3]!==109) {
          row.status='bytecode-unavailable'; row.category='wasm-unknown'; rows.push(row); continue;
        }
        fetched+=code.length; ++resolved;
        const sha256=createHash('sha256').update(code).digest('hex');
        const module=byHash.get(sha256), fixedKind=fixed.get(sha256);
        if (module) ++matched;
        row.sha256=sha256; row.bytes=code.length;
        row.category=fixedKind ?? (module ? 'generated-wasm' : 'wasm-unknown');
        row.status=fixedKind ? 'exact-static-asset' : module ?
          (mode==='upstream' ? 'exact-upstream-jit-offer' : 'exact-guest-block') : 'unmatched';
        if (!interfaces.has(sha256)) interfaces.set(sha256,describe(code));
        row.interface=interfaces.get(sha256);
        if (module && mode!=='upstream') {
          row.guest={trailer:module.trailer,kinds:module.kinds,offered:module.offered,
            windowOffered:module.windowOffered,pcs:module.pcs,pcOverflow:module.pcOverflow,
            // PCs can be offered by earlier processes. These are candidates
            // in the current process's maps, not proof of the executing PC.
            libraryCandidates:libraryCandidates(module.pcs,maps)};
        }
        if (rows.length<32 && code.length<=128*1024 && Number.isSafeInteger(row.interface.importedFunctions)) {
          try {
            const ranges=bodyRanges(code,row.interface.importedFunctions);
            const dump=await call('Debugger.disassembleWasmModule',{scriptId:g.id});
            functionOps(dump.chunk,ranges,row.functions);
            row.disassembly=dump.streamId ? 'first-chunk' : 'complete';
          } catch { row.disassembly='unavailable'; }
        }
        rows.push(row);
      }
      if (mode!=='upstream') assert.ok(resolved>0,'CDP did not return any sampled Wasm bytecode');
      if (mode!=='upstream') assert.ok(matched>0, 'No installed guest Wasm bodies matched');
      await writeFile('hot-'+label+'.json',JSON.stringify(rows));
      // Aggregate across script IDs before truncating the displayed rows.
      // Hundreds of small guest modules can dominate without any one being hot.
      const categories=new Map();
      for (const row of rows) {
        addCpu(row.category??'wasm-unknown',row.samples,row.us);
        const name=['exact-guest-block','exact-upstream-jit-offer'].includes(row.status) ?
          'guest-block' : row.category??'unresolved';
        let category=categories.get(name);
        if (!category) {
          category={name,scripts:0,samples:0,us:0};
          categories.set(name,category);
        }
        ++category.scripts; category.samples+=row.samples; category.us+=row.us;
      }
      const examinedIds=new Set(top.map(g=>g.id));
      let unexaminedSamples=0;
      for (const g of groups.values()) if (!examinedIds.has(g.id)) {
        unexaminedSamples+=g.samples;
        addCpu('wasm-unknown',g.samples,g.us);
      }
      const topFunctions=rows.flatMap(r=>r.functions.map(f=>({scriptId:r.scriptId,
        category:r.category,name:f.name,samples:f.samples,us:f.us,ops:f.ops??null,
        disassembly:r.disassembly??null}))).sort((a,b)=>b.us-a.us || b.samples-a.samples).slice(0,16);
      console.log('HOT_WASM_ATTRIBUTION',JSON.stringify({mode,label,samples:profile.samples.length,
        cpuCategories:[...cpu.values()].sort((a,b)=>b.us-a.us || b.samples-a.samples),topFunctions,
        wasmSamples,wasmScripts:groups.size,resolved,matched,fetchedBytes:fetched,
        unexaminedScripts:groups.size-top.length,unexaminedSamples,
        categories:[...categories.values()].sort((a,b)=>b.us-a.us || b.samples-a.samples),
        registry:{...registry.counts,retainedBytes:registry.retainedBytes,
          entries:registry.modules.length,maxBytes:registry.maxBytes,maxEntries:registry.maxEntries},
        top:rows.slice(0,MAX_ROWS)}));
    },
    async close() {
      try { await call('Profiler.disable'); await call('Debugger.disable'); }
      finally {
        cdp.off('Target.receivedMessageFromTarget',events);
        await cdp.send('Target.detachFromTarget',{sessionId}).catch(()=>{});
        await cdp.detach();
      }
    },
  };
}

// Browser-only diagnostic hook, serialized into the disposable CI Worker.
// Observe the actual stock JIT import; never replace WebAssembly constructors.
// A missing import or unavailable snapshot leaves scripts unknown.
export function installUpstreamHotRegistry(imports) {
  if (globalThis.finishUpstreamHotAttribution) return;
  const maxEntries=16384, maxBytes=64*1024*1024, maxBucket=16;
  const buckets=new Map(), lru=new Map();
  const counts={available:false,calls:0,captured:0,duplicates:0,evictions:0,
    oversize:0,invalid:0,failed:0};
  let held=0, closed=false;
  function remove(entry) {
    if (!lru.delete(entry)) return;
    held-=entry.bytes.length;
    const bucket=buckets.get(entry.key), i=bucket.indexOf(entry);
    if (i>=0) bucket.splice(i,1);
    if (!bucket.length) buckets.delete(entry.key);
    ++counts.evictions;
  }
  function key(bytes) {
    let h=Math.imul(bytes.length,0x9e3779b1);
    for (let i=0;i<=8;++i)
      h=Math.imul(h ^ bytes[Math.floor((bytes.length-1)*i/8)],0x85ebca6b);
    return h>>>0;
  }
  function equal(a,b) {
    if (a.length!==b.length) return false;
    for (let i=0;i<a.length;++i) if (a[i]!==b[i]) return false;
    return true;
  }
  function note(bytes) {
    const k=key(bytes);
    let bucket=buckets.get(k), entry=bucket?.find(e=>equal(e.bytes,bytes));
    if (entry) {
      ++counts.duplicates;
      lru.delete(entry); lru.set(entry,true);
      return;
    }
    while (lru.size>=maxEntries || held+bytes.length>maxBytes)
      remove(lru.keys().next().value);
    bucket=buckets.get(k);
    if (bucket && bucket.length>=maxBucket) {
      remove(bucket[0]); bucket=buckets.get(k);
    }
    if (!bucket) { bucket=[]; buckets.set(k,bucket); }
    entry={key:k,bytes}; bucket.push(entry); lru.set(entry,true);
    held+=bytes.length; ++counts.captured;
  }
  globalThis.finishUpstreamHotAttribution=async()=>{
    if (closed) throw Error('Upstream attribution already closed');
    closed=true;
    const entries=[...lru.keys()], retainedBytes=held, modules=[];
    buckets.clear(); lru.clear(); held=0;
    if (entries.length && !globalThis.crypto?.subtle) throw Error('No SHA-256 in Worker');
    for (let i=0;i<entries.length;i+=64) {
      const group=entries.slice(i,i+64);
      const hashes=await Promise.all(group.map(e=>crypto.subtle.digest('SHA-256',e.bytes)));
      for (let j=0;j<group.length;++j)
        modules.push({sha256:Array.from(new Uint8Array(hashes[j]),v=>v.toString(16).padStart(2,'0')).join(''),
          bytes:group[j].bytes.length});
    }
    return {counts:{...counts},retainedBytes,maxBytes,maxEntries,modules};
  };
  const namespaces=Object.values(imports).filter(v=>v && typeof v.kw_host_jit_compile==='function');
  const memory=imports.env?.memory;
  if (namespaces.length!==1 || !memory?.buffer) return;
  const ns=namespaces[0], original=ns.kw_host_jit_compile;
  const wrapped=function(ptr,len,...rest) {
    if (closed) return original.call(this,ptr,len,...rest);
    ++counts.calls;
    let bytes=null;
    try {
      const p=Number(ptr), n=Number(len), buf=memory.buffer;
      if (!Number.isSafeInteger(p) || !Number.isSafeInteger(n) || p<0 || n<1 ||
          p+n>buf.byteLength) ++counts.invalid;
      else if (n>maxBytes) ++counts.oversize;
      else bytes=new Uint8Array(buf,p,n).slice();
    } catch { ++counts.invalid; }
    const result=original.call(this,ptr,len,...rest);
    if (result<0) ++counts.failed;
    else if (bytes) {
      try { note(bytes); } catch { ++counts.invalid; }
    }
    return result;
  };
  try {
    ns.kw_host_jit_compile=wrapped;
    counts.available=ns.kw_host_jit_compile===wrapped;
  } catch { /* The SDK may expose read-only imports; leave attribution unknown. */ }
}
