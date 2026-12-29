// SPDX-License-Identifier: MIT
// CI-only. Attach to this page's one workload worker, not browser-wide targets.
import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';

const INTERVAL_US=1000;
const MAX_MS=600000;
const IDENTITY_LIMIT=24;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const wasmFrame=f=>/^wasm:\/\//.test(f.url) || /^wasm-function\[\d+\]/.test(f.functionName);

function blockShape(bytes) {
  // The pinned SDK accepts only a single run export with an env.memory import.
  // Limit this inspection to small modules; never compile the Linux/compiler
  // binaries a second time in Node.
  if (bytes.length>1024*1024) return false;
  try {
    const module=new WebAssembly.Module(bytes);
    const exports=WebAssembly.Module.exports(module), imports=WebAssembly.Module.imports(module);
    return exports.length===1 && exports[0].name==='run' && exports[0].kind==='function' &&
      imports.some(i=>i.module==='env' && i.name==='memory' && i.kind==='memory') &&
      imports.every(i=>i.module==='env');
  } catch { return false; }
}

export async function createH3Sampler(page, workerUrl, mode) {
  if (!/^[a-z0-9-]+$/.test(mode)) throw Error('Invalid profile name');
  const known=new Map([
    [hash(await readFile('dist/h3-kernel.wasm')),'linux-dispatcher-wasm'],
    [hash(await readFile('dist/h3-compiler.wasm')),'compiler-wasm'],
  ]);
  if (known.size!==2) throw Error('H3 profiler needs distinct pinned binaries');
  const session=await page.context().newCDPSession(page);
  const requests=new Map();
  let target=null, alive=false, fault=null, nextId=0, wake;
  let active=false, deadline=null, stopPromise=null, timedOut=false, debug=false, enabled=false;
  const ready=new Promise(resolve=>{ wake=resolve; });

  function rejectAll(error) {
    for (const p of requests.values()) { clearTimeout(p.timer); p.reject(error); }
    requests.clear();
  }
  session.on('Target.attachedToTarget',({sessionId,targetInfo})=>{
    if (targetInfo.type!=='worker' || targetInfo.url!==workerUrl) return;
    if (target && target!==sessionId) {
      fault=Error('Multiple matching H3 workers'); wake(); return;
    }
    target=sessionId; alive=true; wake();
  });
  session.on('Target.detachedFromTarget',({sessionId})=>{
    if (sessionId!==target) return;
    alive=false;
    rejectAll(Error('H3 worker detached'));
  });
  session.on('Target.receivedMessageFromTarget',({sessionId,message})=>{
    if (sessionId!==target || !message.startsWith('{"id":')) return;
    let response;
    try { response=JSON.parse(message); }
    catch (e) { fault=e; rejectAll(e); return; }
    const p=requests.get(response.id);
    if (!p) return;
    requests.delete(response.id); clearTimeout(p.timer);
    if (response.error) p.reject(Error(response.error.message || 'CDP worker command failed'));
    else p.resolve(response.result ?? {});
  });
  async function send(method, params={}, timeout=120000) {
    if (fault) throw fault;
    if (!target || !alive) throw Error('H3 worker unavailable');
    const id=++nextId;
    return await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        requests.delete(id); reject(Error('H3 worker CDP timeout: '+method));
      },timeout);
      requests.set(id,{resolve,reject,timer});
      session.send('Target.sendMessageToTarget',{
        sessionId:target,message:JSON.stringify({id,method,params}),
      }).catch(error=>{
        const p=requests.get(id);
        if (p) { requests.delete(id); clearTimeout(p.timer); p.reject(error); }
      });
    });
  }
  try {
    // Page-scoped auto-attachment only; no enumeration of browser targets.
    await session.send('Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:false,
      flatten:false,filter:[{type:'worker',exclude:false},{exclude:true}]});
  } catch (e) {
    await session.detach().catch(()=>{});
    throw e;
  }
  async function start() {
    let timer;
    try {
      await Promise.race([ready,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('Target workload worker was not attached')),30000);
      })]);
    } finally { clearTimeout(timer); }
    if (fault || !alive) throw fault ?? Error('Workload worker is not alive');
    await send('Profiler.enable'); enabled=true;
    await send('Profiler.setSamplingInterval',{interval:INTERVAL_US});
    await send('Profiler.start'); active=true;
    deadline=setTimeout(()=>{
      timedOut=true;
      if (active) {
        active=false; stopPromise=send('Profiler.stop');
        stopPromise.catch(()=>{});
      }
    },MAX_MS);
  }
  async function identify(scriptIds) {
    const kinds=new Map(), identities=[];
    if (!scriptIds.length) return {kinds,identities};
    let opened=false;
    try {
      // Identity lookup happens after sampling stops. Only the top sampled
      // Wasm script IDs are inspected; other scripts remain unidentified.
      await send('Debugger.enable'); debug=true; opened=true;
      for (const scriptId of scriptIds) {
        let kind='wasm-unidentified', digest=null, error=null;
        try {
          let bytecode;
          try { ({bytecode}=await send('Debugger.getWasmBytecode',{scriptId})); }
          catch { ({bytecode}=await send('Debugger.getScriptSource',{scriptId})); }
          if (!bytecode) throw Error('No Wasm bytecode returned');
          const bytes=Buffer.from(bytecode,'base64');
          digest=hash(bytes);
          kind=known.get(digest) ?? (blockShape(bytes) ? 'generated-block-shape' : 'wasm-other');
        } catch (e) { error=String(e.message ?? e).slice(0,200); }
        kinds.set(scriptId,kind);
        identities.push({scriptId,kind,sha256:digest,...(error ? {error} : {})});
      }
    } catch (e) {
      identities.push({error:'Debugger identity lookup: '+String(e.message ?? e).slice(0,200)});
    } finally {
      if (opened) { await send('Debugger.disable'); debug=false; }
    }
    return {kinds,identities};
  }
  async function summarize(profile) {
    const {nodes,samples,timeDeltas,startTime,endTime}=profile;
    if (!Array.isArray(nodes) || !Array.isArray(samples) || !samples.length ||
        !Array.isArray(timeDeltas) || samples.length!==timeDeltas.length ||
        !Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime<startTime)
      throw Error('Invalid H3 CPU profile');
    const frames=new Map(nodes.map(n=>[n.id,n.callFrame]));
    const functions=new Map(), scripts=new Map();
    let sampledUs=0;
    for (let i=0;i<samples.length;++i) {
      const f=frames.get(samples[i]), us=timeDeltas[i];
      if (!f || !Number.isFinite(us) || us<0) throw Error('Invalid H3 CPU sample');
      sampledUs+=us;
      const key=JSON.stringify([f.scriptId,f.functionName,f.url,f.lineNumber,f.columnNumber]);
      let row=functions.get(key);
      if (!row) { row={frame:f,us:0,count:0}; functions.set(key,row); }
      row.us+=us; ++row.count;
      if (wasmFrame(f) && f.scriptId!=='0')
        scripts.set(f.scriptId,(scripts.get(f.scriptId)??0)+us);
    }
    const ranked=[...scripts].sort((a,b)=>b[1]-a[1]).slice(0,IDENTITY_LIMIT).map(([id])=>id);
    const {kinds,identities}=await identify(ranked);
    function kind(f) {
      if (wasmFrame(f)) return kinds.get(f.scriptId) ?? 'wasm-unidentified';
      if (/^\((idle|program|garbage collector)\)$/.test(f.functionName)) return 'v8';
      return f.url ? 'javascript' : 'native-or-v8';
    }
    const byKind={};
    for (const {frame,us} of functions.values()) {
      const k=kind(frame); byKind[k]=(byKind[k]??0)+us;
    }
    const top=[...functions.values()].sort((a,b)=>b.us-a.us).slice(0,30).map(({frame:f,us,count})=>({
      kind:kind(f),function:f.functionName || '(anonymous)',url:(f.url??'').slice(0,300),
      scriptId:f.scriptId,line:f.lineNumber,column:f.columnNumber,
      selfMs:Math.round(us/1000),samples:count,
    }));
    return {intervalUs:INTERVAL_US,maxMs:MAX_MS,samples:samples.length,
      wallMs:Math.round((endTime-startTime)/1000),sampledMs:Math.round(sampledUs/1000),
      byKindMs:Object.fromEntries(Object.entries(byKind).map(([k,us])=>[k,Math.round(us/1000)])),
      wasmScriptsSeen:scripts.size,identityLimit:IDENTITY_LIMIT,identities,top};
  }
  async function finish() {
    clearTimeout(deadline);
    if (!stopPromise) {
      if (!active) throw Error('H3 profiler not started');
      active=false; stopPromise=send('Profiler.stop');
    }
    const {profile}=await stopPromise;
    await mkdir('h3-profiles',{recursive:true});
    const path='h3-profiles/'+mode+'.cpuprofile';
    await writeFile(path,JSON.stringify(profile));
    if (timedOut) throw Error('H3 CPU profile exceeded its time limit');
    const summary=await summarize(profile);
    await send('Profiler.disable'); enabled=false;
    return {path,...summary};
  }
  async function dispose() {
    clearTimeout(deadline);
    if (active && alive) {
      active=false;
      await send('Profiler.stop',{},5000).catch(()=>{});
    }
    if (stopPromise) await stopPromise.catch(()=>{});
    if (debug && alive) await send('Debugger.disable',{},5000).catch(()=>{});
    if (enabled && alive) await send('Profiler.disable',{},5000).catch(()=>{});
    await session.send('Target.setAutoAttach',{
      autoAttach:false,waitForDebuggerOnStart:false,flatten:false,
    }).catch(()=>{});
    await session.detach().catch(()=>{});
    rejectAll(Error('H3 sampler disposed'));
  }
  return {start,finish,dispose};
}
