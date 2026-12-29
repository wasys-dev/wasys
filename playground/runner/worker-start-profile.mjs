// SPDX-License-Identifier: MIT
// CI only. Sample the dedicated runtime Worker during one real Python launch.
// After sampling, identify the fixed images by SHA and report generated code by ABI shape separately.
import {strict as assert} from 'node:assert';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';

const MAX_SCRIPTS=512, MAX_SCRIPT_BYTES=32*1024*1024, MAX_FETCH_BYTES=96*1024*1024;
const short=s=>String(s??'').slice(0,160);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
function jsCategory(url) {
  if (/\/snapshot-compiler\.mjs(?:\?|$)/.test(url)) return 'compiler-js';
  if (/\/(?:h3-bridge|h3-jit-memo|h3-portable|cir-bridge|cir-memo)\.mjs(?:\?|$)/.test(url))
    return 'bridge-js';
  return 'worker-js';
}
function displayUrl(url) {
  try { return short(new URL(url).pathname); } catch { return null; }
}

// Count body bytes and identify the actual entry points of sampled modules.
// No measurement includes parsing or compiling this post-run metadata.
function sampledShape(bytes) {
  let off=8;
  function u32() {
    let v=0;
    for (let i=0;i<5 && off<bytes.length;++i) {
      const b=bytes[off++];
      v+=(b&127)*2**(7*i);
      if (!(b&128) && v<=0xffffffff) return v;
    }
    throw Error('Invalid Wasm section length');
  }
  const entries=[], bodies=[];
  while (off<bytes.length) {
    const id=bytes[off++], size=u32(), end=off+size;
    if (end>bytes.length) throw Error('Invalid Wasm section');
    if (id===7) {
      const count=u32();
      for (let j=0;j<count;++j) {
        const length=u32();
        off+=length;
        const kind=bytes[off++], index=u32();
        if (kind===0) entries.push(index);
      }
    } else if (id===10) {
      const count=u32();
      for (let j=0;j<count;++j) {
        const length=u32();
        bodies.push(length);
        off+=length;
      }
    }
    if (off>end) throw Error('Truncated Wasm metadata');
    off=end;
  }
  const funcs=WebAssembly.Module.imports(new WebAssembly.Module(bytes))
    .filter(i=>i.kind==='function');
  return {size:bytes.length, entries, bodies, imports:funcs.length, bytes, funcs};
}

// Only decode the most heavily sampled generated bodies, after Profiler.stop.
// Report static opcode counts and edges, not guest bytes, PCs or immediates.
async function describeRoles(mode, shaped, selectedShapes) {
  const wabt=await (await import(process.env.WABT_ENTRY)).default();
  const summaries=[];
  for (const f of shaped.slice(0,20)) {
    const shape=selectedShapes.get(f.identity);
    if (!shape) continue;
    let mod;
    try {
      mod=wabt.readWasm(Uint8Array.from(shape.bytes),{
        readDebugNames:false, simd:true, threads:true, tail_call:true,
        memory64:true, multi_memory:true, exceptions:true, reference_types:true
      });
      const text=mod.toText({foldExprs:false,inlineExport:false});
      const body=text.split('\n  (').find(s=>s.startsWith('func (;'+f.index+';)'));
      if (!body) continue;
      const counts={}, edges={};
      for (const line of body.split('\n').slice(1)) {
        const [op,arg]=line.trim().split(/\s+/);
        const name=op.replace(/\)+$/,'');
        if (/\.(?:atomic\.)?(?:load|store)|^(?:if|loop|br_if|call|call_indirect|return_call|return_call_indirect)$/.test(name))
          counts[name]=(counts[name]??0)+1;
        if (name==='call' || name==='return_call') {
          const idx=Number(arg.replace(/\)+$/,''));
          const target=shape.funcs[idx]?.name ?? ('local#'+idx);
          edges[target]=(edges[target]??0)+1;
        }
      }
      summaries.push([f.index,f.exported,f.body,f.bytes,f.us,counts,edges]);
    } finally { mod?.destroy(); }
  }
  console.log('H3_BODY_ROLES',JSON.stringify({mode,summaries}));
  assert.ok(summaries.length,'No hot body disassembled');
}

export async function profileStartWorker(browser,round,mode) {
  assert.ok(round===1 || round===3 || round==='hot','Invalid Python launch number');
  const cdp=await browser.newBrowserCDPSession();
  let sessionId, sequence=0, running=false, stopped=false, debuggerEnabled=false;
  const pending=new Map(), scripts=new Map();
  let scriptOverflow=0;
  function event(message) {
    if (message.sessionId!==sessionId) return;
    const data=JSON.parse(message.message);
    if (data.id!==undefined) {
      const p=pending.get(data.id);
      if (!p) return;
      pending.delete(data.id); clearTimeout(p.timer);
      if (data.error) p.reject(Error(p.method+' failed: '+short(data.error.message)));
      else p.resolve(data.result);
    } else if (data.method==='Debugger.scriptParsed') {
      const p=data.params;
      if (p.scriptLanguage!=='WebAssembly' && !p.url?.startsWith('wasm:')) return;
      if (scripts.size>=65536) { ++scriptOverflow; return; }
      scripts.set(p.scriptId,{length:p.length});
    }
  }
  function call(method,params={}) {
    return new Promise((resolve,reject)=>{
      const id=++sequence;
      const timer=setTimeout(()=>{pending.delete(id);reject(Error('Worker CDP timeout: '+method));},60000);
      pending.set(id,{resolve,reject,timer,method});
      cdp.send('Target.sendMessageToTarget',{sessionId,message:JSON.stringify({id,method,params})})
        .catch(e=>{const p=pending.get(id); if (p) {pending.delete(id);clearTimeout(timer);p.reject(e);}});
    });
  }
  async function evaluate(expression) {
    const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if (r.exceptionDetails) throw Error('Worker profile hook failed: '+short(r.exceptionDetails.text));
    return r.result?.value;
  }
  async function close() {
    if (sessionId) {
      if (running && !stopped) await call('Profiler.stop').catch(()=>{});
      await call('Profiler.disable').catch(()=>{});
      if (debuggerEnabled) await call('Debugger.disable').catch(()=>{});
      await cdp.send('Target.detachFromTarget',{sessionId}).catch(()=>{});
    }
    cdp.off('Target.receivedMessageFromTarget',event);
    for (const p of pending.values()) {clearTimeout(p.timer);p.reject(Error('Worker profile closed'));}
    pending.clear();
    await cdp.detach().catch(()=>{});
  }
  try {
    const {targetInfos}=await cdp.send('Target.getTargets');
    const workers=targetInfos.filter(t=>t.type==='worker' && t.url.includes('/run/worker.mjs'));
    assert.equal(workers.length,1,'Expected one Linux runtime worker');
    ({sessionId}=await cdp.send('Target.attachToTarget',{targetId:workers[0].targetId,flatten:false}));
    cdp.on('Target.receivedMessageFromTarget',event);
    await call('Profiler.enable');
    await call('Profiler.setSamplingInterval',{interval:1000});
  } catch (e) { await close(); throw e; }

  return {
    async start() {
      assert.ok(!running && !stopped);

      if (mode!=='upstream') assert.equal(await evaluate('globalThis.beginH3HotAttribution()'),true);
      await call('Profiler.start'); running=true;
    },
    async stop(commandMs) {
      assert.ok(running && !stopped);
      const {profile}=await call('Profiler.stop'); stopped=true; running=false;
      // Enable the debugger only after the measured command has completed.
      await call('Debugger.enable'); debuggerEnabled=true;
      const registry=mode==='upstream' ? {modules:[]} : await evaluate('globalThis.finishH3HotAttribution()');
      if (mode!=='upstream') assert.ok(registry.modules.length);
      const generated=new Map(registry.modules.map(m=>[m.sha256,m]));
      const fixed=new Map();
      for (const [file,category] of [['dist/upstream32.wasm','kernel-wasm'], ['dist/h3-kernel.wasm','kernel-wasm'],
          ['dist/h3-compiler.wasm','compiler-wasm']]) fixed.set(sha(await readFile(file)),category);

      assert.ok(Array.isArray(profile.samples) && profile.samples.length &&
        profile.timeDeltas?.length===profile.samples.length,'Missing Worker samples');
      const frames=new Map(profile.nodes.map(n=>[n.id,n.callFrame]));
      const raw=new Map(), wasm=new Map();
      let sampledUs=0;
      for (let i=0;i<profile.samples.length;++i) {
        const f=frames.get(profile.samples[i]), us=profile.timeDeltas[i];
        assert.ok(Number.isSafeInteger(us) && us>=0,'Invalid CDP sample interval');
        sampledUs+=us;
        const id=f?.scriptId??'', url=f?.url??'', name=f?.functionName??'';
        const key=JSON.stringify([id,url,name,f?.lineNumber,f?.columnNumber]);
        let row=raw.get(key);
        if (!row) {
          const isWasm=scripts.has(id) || url.startsWith('wasm:') || /^wasm-function\[\d+\]$/.test(name);
          row={id,url,name,line:f?.lineNumber??null,column:f?.columnNumber??null,isWasm,samples:0,us:0};
          raw.set(key,row);
        }
        ++row.samples; row.us+=us;
        if (row.isWasm) {
          let g=wasm.get(id);
          if (!g) {g={id,us:0,samples:0};wasm.set(id,g);}
          ++g.samples; g.us+=us;
        }
      }
      // Limit CDP bytecode transfers. Unresolved scripts stay unknown.
      const ranked=[...wasm.values()].sort((a,b)=>b.us-a.us || b.samples-a.samples);
      const resolved=new Map();
      let fetched=0, attempts=0;
      for (const g of ranked.slice(0,MAX_SCRIPTS)) {
        const known=scripts.get(g.id);
        if ((known?.length??0)>MAX_SCRIPT_BYTES || fetched>=MAX_FETCH_BYTES) {
          resolved.set(g.id,{category:'wasm-unknown',reason:'size-limit'}); continue;
        }
        ++attempts;
        let bytes;
        try {
          let source=await call('Debugger.getScriptSource',{scriptId:g.id});
          if (!source.bytecode) source=await call('Debugger.getWasmBytecode',{scriptId:g.id});
          if (source.bytecode) bytes=Buffer.from(source.bytecode,'base64');
        } catch { /* A collected script may no longer have bytecode. */ }
        if (!bytes || bytes.length<8 || bytes[0]!==0 || bytes[1]!==97 ||
            bytes[2]!==115 || bytes[3]!==109 || bytes.length>MAX_SCRIPT_BYTES ||
            fetched+bytes.length>MAX_FETCH_BYTES) {
          resolved.set(g.id,{category:'wasm-unknown',reason:'bytecode-unavailable-or-limit'}); continue;
        }
        fetched+=bytes.length;
        const hash=sha(bytes);
        let category=fixed.get(hash) ?? (generated.has(hash) ? 'wf-block-hash' : 'wasm-unknown');
        if (category==='wasm-unknown') {
          // No instantiation, only module metadata. These are shape matches,
          // never proof of producer identity. Unsupported features stay unknown.
          try {
            const mod=new WebAssembly.Module(bytes);
            const imp=WebAssembly.Module.imports(mod), exp=WebAssembly.Module.exports(mod);
            const memory=imp.some(i=>i.module==='env' && i.kind==='memory' && i.name==='memory');
            if (mode==='upstream' && memory &&
                imp.every(i=>i.module==='env' && (i.kind==='memory'||i.kind==='table')) &&
                exp.length===1 && exp[0].name==='f' && exp[0].kind==='function')
              category='kw-block-shape';
            if (mode!=='upstream' && ['wafex.fp','wafex.pc'].some(name=>
                WebAssembly.Module.customSections(mod,name).some(x=>x.byteLength===8)))
              category='wf-block-shape';
          } catch { /* unrecognized */ }
        }
        let shape;
        if (category==='wf-block-hash' || category==='kw-block-shape') {
          try { shape=sampledShape(bytes); } catch { /* leave shape unknown */ }
        }
        resolved.set(g.id,{category,hash,shape,reason:category==='wasm-unknown' ? 'hash-unmatched' : null});
      }
      const categories=new Map(), totals={code:{samples:0,us:0},runtime:{samples:0,us:0},unknown:{samples:0,us:0}};
      const functions=new Map();
      for (const row of raw.values()) {
        let category, attribution, identity, index=null, reason=null;
        if (row.name==='(garbage collector)') {category='gc';attribution='runtime';}
        else if (row.name==='(idle)') {category='idle';attribution='runtime';}
        else if (row.isWasm) {
          const info=resolved.get(row.id);
          category=info?.category??'wasm-unknown';
          attribution=category==='wasm-unknown' ? 'unknown' : 'code';
          reason=info?.reason??(!info ? 'script-limit-or-unavailable' : null);
          identity=info?.hash??null;
          const m=/^wasm-function\[(\d+)\]$/.exec(row.name);
          if (m && Number.isSafeInteger(Number(m[1]))) index=Number(m[1]);
        } else if (/^https?:\/\//.test(row.url) && row.id!=='0') {
          category=jsCategory(row.url); attribution='code'; identity=displayUrl(row.url);
        } else {
          category='other-unknown'; attribution='unknown'; reason='no-script-location';
        }
        let c=categories.get(category);
        if (!c) {c={category,attribution,samples:0,us:0};categories.set(category,c);}
        c.samples+=row.samples; c.us+=row.us;
        totals[attribution].samples+=row.samples; totals[attribution].us+=row.us;
        const key=JSON.stringify([category,identity??row.id,row.name,index,row.line,row.column,reason]);
        let f=functions.get(key);
        if (!f) {
          f={category,identity:identity??null,name:short(row.name)||'<anonymous>',index,
            line:category.endsWith('-js') ? row.line : null,
            column:category.endsWith('-js') ? row.column : null,reason,samples:0,us:0};
          if (identity && generated.has(identity)) {
            const m=generated.get(identity);
            f.bytes=m.bytes; f.trailer=m.trailer; f.lanes=m.kinds;
          }
          const shape=resolved.get(row.id)?.shape;
          if (shape && index!==null && index>=shape.imports && index-shape.imports<shape.bodies.length) {
            f.body=shape.bodies[index-shape.imports];
            f.exported=shape.entries.includes(index);
            f.bytes=shape.size;
            f.imports=shape.imports;
            f.bodies=shape.bodies.slice(0,12);
          }
          functions.set(key,f);
        }
        f.samples+=row.samples; f.us+=row.us;
      }
      const sort=(a,b)=>b.us-a.us || b.samples-a.samples;
      const all=[...functions.values()].sort(sort);
      const select=(predicate,n)=>all.filter(predicate).slice(0,n);
      const shaped=all.filter(f=>f.body>0);
      const selectedShapes=new Map([...resolved.values()].filter(x=>x.shape).map(x=>[x.hash,x.shape]));
      await describeRoles(mode,shaped,selectedShapes);
      assert.ok(shaped.length,'No sampled Wasm body resolved');
      const histogram={};
      for (const f of shaped) {
        const group=(f.exported?'exported':'internal')+'-'+(f.body<256?'small':f.body<1024?'medium':'large');
        histogram[group]=(histogram[group]??0)+f.us;
      }
      console.log('H3_BODY_SAMPLES',JSON.stringify({mode,histogram,top:shaped.slice(0,16).map(
        f=>[f.index,f.exported,f.body,f.bytes,f.us,f.imports,f.bodies])}));
      const wallUs=profile.endTime-profile.startTime;
      assert.ok(Number.isFinite(wallUs) && wallUs>0,'Invalid CDP profile duration');
      console.log('H3_START_PROFILE',JSON.stringify({mode,round,commandMs,intervalUs:1000,
        wallUs,sampledUs,tailUs:Math.max(0,wallUs-sampledUs),overrunUs:Math.max(0,sampledUs-wallUs),
        attribution:totals,categories:[...categories.values()].sort(sort),
        topJs:select(f=>f.category.endsWith('-js'),48),
        topKernel:select(f=>f.category==='kernel-wasm',32),
        topCompiler:select(f=>f.category==='compiler-wasm'||f.category==='compiler-js',24),
        topGenerated:select(f=>f.category.endsWith('-block-shape') || f.category==='wf-block-hash',24),
        topUnknown:select(f=>f.category.endsWith('-unknown'),16),
        wasmScripts:wasm.size,bytecodeAttempts:attempts,bytecodeBytes:fetched,scriptOverflow,
        registered:generated.size}));
    },
    close,
  };
}
