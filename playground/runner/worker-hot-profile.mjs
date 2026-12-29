// SPDX-License-Identifier: MIT
// Diagnostic only. Sample the dedicated Linux worker, then identify sampled
// Wasm scripts by exact SHA-256 of CDP's bytecode. Never print source or code.
import {strict as assert} from 'node:assert';
import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';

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

export async function profileHotWorker(browser,mode) {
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
      const registry=mode==='upstream' ? {modules:[],counts:{}} :
        await evaluate('globalThis.finishH3HotAttribution()');
      assert.ok(registry?.modules && Array.isArray(registry.modules),'Missing Wasm registry');
      const byHash=new Map(registry.modules.map(m=>[m.sha256,m]));
      const frames=new Map(profile.nodes.map(n=>[n.id,n.callFrame]));
      const groups=new Map();
      let wasmSamples=0;
      for (let i=0;i<profile.samples.length;++i) {
        const f=frames.get(profile.samples[i]);
        if (!f || (!f.url?.startsWith('wasm:') && !scripts.has(f.scriptId))) continue;
        ++wasmSamples;
        let g=groups.get(f.scriptId);
        if (!g) {
          g={id:f.scriptId,url:short(f.url),samples:0,us:0,functions:new Map()};
          groups.set(f.scriptId,g);
        }
        const us=profile.timeDeltas?.[i]??0, fn=short(f.functionName)||'<anonymous>';
        ++g.samples; g.us+=us;
        const v=g.functions.get(fn)??{name:fn,samples:0,us:0};
        ++v.samples; v.us+=us; g.functions.set(fn,v);
      }
      assert.ok(wasmSamples>0,'No sampled Wasm functions');
      const top=[...groups.values()].sort((a,b)=>b.us-a.us || b.samples-a.samples).slice(0,MAX_SCRIPTS);
      let fetched=0,resolved=0,matched=0;
      const rows=[], interfaces=new Map();
      for (const g of top) {
        const row={scriptId:g.id,url:g.url,samples:g.samples,us:g.us,
          functions:[...g.functions.values()].sort((a,b)=>b.us-a.us || b.samples-a.samples).slice(0,6)};
        const known=scripts.get(g.id);
        if ((known?.length??0)>MAX_SCRIPT_BYTES || fetched>=MAX_FETCH_BYTES) {
          row.status='size-limit'; rows.push(row); continue;
        }
        let code;
        try {
          let source=await call('Debugger.getScriptSource',{scriptId:g.id});
          if (!source.bytecode) source=await call('Debugger.getWasmBytecode',{scriptId:g.id});
          if (source.bytecode) code=Buffer.from(source.bytecode,'base64');
        } catch { /* CDP can discard a collected script. */ }
        if (!code || code.length>MAX_SCRIPT_BYTES || fetched+code.length>MAX_FETCH_BYTES ||
            code.length<8 || code[0]!==0 || code[1]!==97 || code[2]!==115 || code[3]!==109) {
          row.status='bytecode-unavailable'; rows.push(row); continue;
        }
        fetched+=code.length; ++resolved;
        const sha256=createHash('sha256').update(code).digest('hex');
        const module=byHash.get(sha256);
        if (module) ++matched;
        row.sha256=sha256; row.bytes=code.length; row.status=module?'exact-guest-block':'unmatched';
        if (!interfaces.has(sha256)) interfaces.set(sha256,describe(code));
        row.interface=interfaces.get(sha256);
        if (module) {
          row.guest={trailer:module.trailer,kinds:module.kinds,offered:module.offered,
            windowOffered:module.windowOffered,pcs:module.pcs,pcOverflow:module.pcOverflow,
            // PCs can be offered by earlier processes. These are candidates
            // in the current process's maps, not proof of the executing PC.
            libraryCandidates:libraryCandidates(module.pcs,maps)};
        }
        if (rows.length<32 && code.length<=128*1024) {
          try {
            const dump=await call('Debugger.disassembleWasmModule',{scriptId:g.id});
            const histogram={};
            for(const text of dump.chunk.lines) {
              const op=text.trim().split(/\s+/)[0];
              if (/^[a-z][a-z0-9._]*$/.test(op)) histogram[op]=(histogram[op]??0)+1;
            }
            row.ops=histogram;
          } catch { row.ops=null; }
        }
        rows.push(row);
      }
      assert.ok(resolved>0,'CDP did not return any sampled Wasm bytecode');
      if (mode!=='upstream') assert.ok(matched>0, 'No installed guest Wasm bodies matched');
      await writeFile('hot-'+mode+'.json',JSON.stringify(rows));
      // Aggregate across script IDs before truncating the displayed rows.
      // Hundreds of small guest modules can dominate without any one being hot.
      const categories=new Map();
      for (const row of rows) {
        const name=row.status==='exact-guest-block' ? 'guest-block' :
          row.interface?.kind??'unresolved';
        let category=categories.get(name);
        if (!category) {
          category={name,scripts:0,samples:0,us:0};
          categories.set(name,category);
        }
        ++category.scripts; category.samples+=row.samples; category.us+=row.us;
      }
      const examinedIds=new Set(top.map(g=>g.id));
      let unexaminedSamples=0;
      for (const g of groups.values()) if (!examinedIds.has(g.id)) unexaminedSamples+=g.samples;
      console.log('HOT_WASM_ATTRIBUTION',JSON.stringify({mode,samples:profile.samples.length,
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
