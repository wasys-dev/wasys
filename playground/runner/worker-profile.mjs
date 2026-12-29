// SPDX-License-Identifier: MIT
// CPU sampling only. Never use these profiled wall times for paired claims.
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';

export async function profileWorker(browser, mode) {
  const cdp=await browser.newBrowserCDPSession();
  const {targetInfos}=await cdp.send('Target.getTargets');
  const workers=targetInfos.filter(t=>t.type==='worker' && t.url.includes('/run/worker.mjs'));
  assert.equal(workers.length,1,'Dedicated runtime workers '+JSON.stringify(targetInfos.map(t=>[t.type,t.url.slice(-55)])));
  const {sessionId}=await cdp.send('Target.attachToTarget',{targetId:workers[0].targetId,flatten:false});
  let sequence=0;
  const call=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++sequence;
    const answer=event=>{
      if (event.sessionId!==sessionId) return;
      const data=JSON.parse(event.message);
      if(data.id!==id) return;
      cleanup();
      if (data.error) reject(Error(JSON.stringify(data.error)));
      else resolve(data.result);
    };
    const cleanup=()=>{clearTimeout(timer);cdp.off('Target.receivedMessageFromTarget',answer);};
    const timer=setTimeout(()=>{cleanup();reject(Error('Worker CPU sampling timeout '+method));},30000);
    cdp.on('Target.receivedMessageFromTarget',answer);
    cdp.send('Target.sendMessageToTarget',{sessionId,message:JSON.stringify({id,method,params})})
      .catch(e=>{cleanup();reject(e);});
  });
  await call('Profiler.enable');
  await call('Profiler.setSamplingInterval',{interval:1000});
  return {
    start:()=>call('Profiler.start'),
    async stop(stage) {
      const {profile}=await call('Profiler.stop');
      const samples=profile.samples.length;
      assert.ok(samples>100,'insufficient worker samples');
      const byId=new Map(profile.nodes.map(n=>[n.id,n.callFrame]));
      const self=new Map();
      for (const id of profile.samples) {
        const {functionName,url}=byId.get(id);
        const label=(url?.startsWith('wasm:')?'wasm/':'')+(functionName||'<anonymous>');
        self.set(label,(self.get(label)??0)+1);
      }
      const top=[...self].sort((a,b)=>b[1]-a[1]).slice(0,30);
      console.log('WORKER_CPU',JSON.stringify({mode,stage,samples,top}));
      await writeFile('worker-'+mode+'-'+stage+'.cpuprofile', JSON.stringify(profile));
    },
    async close() {
      await call('Profiler.disable');
      await cdp.send('Target.detachFromTarget',{sessionId});
      await cdp.detach();
    },
  };
}
