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
  return {size:bytes.length, entries, bodies, imports:funcs.length};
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

      if(mode!=='upstream') await evaluate('globalThis.hotEdges(true)');
      running=true;
    },
    async stop() {
      assert.ok(running && !stopped);
      running=false;stopped=true;
      if(mode==='upstream')return;
      const data=await evaluate('globalThis.hotEdges()');
      console.log('H3_HELPER_EDGES',JSON.stringify(data));
      assert.ok(data.entries>0 && data.loads>0 && data.fallbacks<=data.loads && data.mru1+data.mru2Only<=data.loads && data.sameAddress<=data.within64 && data.within64<=data.mru2Only);
    },
    close,
  };
}
