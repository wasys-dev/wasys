// SPDX-License-Identifier: MIT
import { chromium } from 'playwright-core';
import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { appendFile, readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import registry from '../registry.mjs';
import {summarizeLinkedResults, summarizeLinkedRuns} from './linked-results.mjs';

const app = process.argv[2];
const images = {
  alpine: 'alpine:3.24',
  debian: 'debian:13-slim',
  python: 'python@sha256:126f2210ebec7ff8255c04c07ffe01d28b3bbce1bad53db9eb07291d26515b42',
  postgres: 'postgres:17-alpine',
};
assert.ok(Object.hasOwn(images, app));
const hosted = process.env.PLAYGROUND_URL;
const paired = process.env.OCI_RUNTIME_PAIRS === '1';
const cliWorkload = process.env.H3_CLI_WORKLOAD === '1';
if (paired) assert.ok(!hosted && app === 'python');
if (cliWorkload) assert.ok(paired && !hosted && app === 'python' && process.env.OCI_H3 === '1',
  'CLI workload requires the local H3 Python comparison');
// POSIX shell quoting: the JSON is one single-quoted argument. The pipe
// supplies stdin without a file, network access, or an extra Python helper.
const cliTask=String.raw`printf '%s\n' '{"z":3,"a":[true,null,{"b":2,"a":"x"}]}' | NO_COLOR=1 python3 -m json.tool --compact --sort-keys`;
const cliExpected='{"a":[true,null,{"a":"x","b":2}],"z":3}';
// Existing cumulative counters only; no per-access instrumentation.
const hotBackendFields=['dispatches','tailHits','resolves','resolved','chainHits','chainHintHits',
  'crossPageHits','hits','misses','compiles','retired','flushAll','rebind','kernelWrites',
  'installed','released'];
function h3CounterDelta(start,end) {
  assert.ok(start?.backend && end?.backend && start?.stats && end?.stats,'Missing H3 counter snapshots');
  const diff=(a,b,name)=>{
    assert.ok(Number.isSafeInteger(a) && Number.isSafeInteger(b) && a>=0 && b>=a,
      'Invalid cumulative counter '+name);
    return b-a;
  };
  const out=Object.fromEntries(hotBackendFields.map(k=>[k,diff(start.backend[k],end.backend[k],k)]));
  for (const k of ['blocksExecuted','insnsExecuted','promotedEntries'])
    out['cir'+k[0].toUpperCase()+k.slice(1)]=diff(start.stats[k],end.stats[k],k);
  return out;
}
// Diagnostics only: old kernels return zero for unknown fixed-entry indices.
// Require at least one observed nonzero before interpreting zeros as counters.
function warmFunnelReport(samples) {
  const keys=['authenticated','compiled','prepared','armed','installed','published','ambiguous','mixedQueries'];
  const readings=samples.map(s=>s.warmFunnel);
  if (readings.some(r=>!r || !['observed','zero-or-unsupported'].includes(r.status) ||
      !r.values || keys.some(k=>!Number.isSafeInteger(r.values[k]) || r.values[k]<0)))
    return {status:'unavailable-or-invalid',end:null,delta:null};
  if (!readings.some(r=>r.status==='observed'))
    return {status:'zero-or-unsupported',end:null,delta:null};
  if (readings.some((r,i)=>i && keys.some(k=>r.values[k]<readings[i-1].values[k])))
    return {status:'nonmonotonic',end:null,delta:null};
  return {status:'observed',end:readings.at(-1).values,
    delta:samples.slice(1,4).map((s,i)=>({stage:s.stage,
      ...Object.fromEntries(keys.map(k=>[k,readings[i+1].values[k]-readings[i].values[k]]))}))};
}
// Cumulative diagnostic counters; storage fields are end-of-window gauges.
function regionCoverageDelta(start,end) {
  assert.ok(start && end,'Missing region coverage snapshots');
  const keys=['observations','unavailable','valid','invalid','boundaryCandidates','prefixMisses','shortInputs',
    'signatureConflicts','covered','samePC','otherPC','fullSamePC','fullOtherPC','coveredBytes','samePCBytes','otherPCBytes',
    'stored','duplicateRegions','replacements','evictions','indexEvictions'];
  const delta={};
  for (const key of keys) {
    assert.ok(Number.isSafeInteger(start[key]) && Number.isSafeInteger(end[key]) &&
      end[key]>=start[key] && start[key]>=0,'Invalid region coverage counter '+key);
    delta[key]=end[key]-start[key];
  }
  return {...delta,entries:end.entries,storageBytes:end.storageBytes,nodes:end.nodes,indexedNodes:end.indexedNodes};
}
const compareSingleStep = !hosted && process.env.COMPARE_SINGLE_STEP === '1';
const h3Variant='pfn-batch-edge-online-joint-defer-hot-exact-shared-sets-rolling-prefix-32';
const h3RegionCoverage=process.env.H3_REGION_COVERAGE==='1';
if (h3RegionCoverage) assert.ok(paired && !hosted && process.env.OCI_H3==='1',
  'Region coverage requires the local H3 compiler comparison');
const h3StageFixed=process.env.H3_STAGE_FIXED_ENTRIES==='1';
if (h3StageFixed) assert.ok(paired && !hosted && process.env.OCI_H3==='1' && !h3RegionCoverage,
  'Fixed entry staging requires the local H3 comparison without region coverage');
const h3AlignedOrigin=process.env.H3_ALIGNED_ORIGIN==='1';
if (h3AlignedOrigin) assert.ok(paired && !hosted && process.env.OCI_H3==='1' &&
  !h3RegionCoverage && !h3StageFixed,'Aligned origin requires a separate local H3 comparison');
const h3WarmAB=process.env.H3_WARM_AB==='1';
if (h3WarmAB) assert.ok(h3AlignedOrigin && paired && !hosted && process.env.OCI_H3==='1',
  'Warm targets require the local aligned AP comparison');
const h3WarmFunnel=process.env.H3_WARM_FUNNEL==='1';
if (h3WarmFunnel) assert.ok(h3WarmAB,'Warm funnel requires the warm comparison');
const h3CandidateMode=(h3AlignedOrigin ? 'alt-aligned-' : h3RegionCoverage ? 'alt-coverage-' :
  h3StageFixed ? 'alt-stage-fixed-' : 'alt-')+h3Variant;
const funnelPrefix=h3WarmFunnel ? 'funnel-' : '';
const h3WarmControlMode=funnelPrefix+'warm-control-'+h3CandidateMode;
const h3WarmMode=funnelPrefix+'warm-targets-'+h3CandidateMode;
const h3Pins=process.env.OCI_H3==='1' && paired
  ? JSON.parse(await readFile('dist/h3-compiler-pins.json','utf8')) : null;
if (h3Pins) {
  assert.match(h3Pins.original,/^[0-9a-f]{64}$/,'Missing original compiler pin');
  assert.match(h3Pins.candidate,/^[0-9a-f]{64}$/,'Missing candidate compiler pin');
  assert.notEqual(h3Pins.original,h3Pins.candidate,'Compiler pins must differ');
}
// Record-only evidence. The first Python launch records, the next two reuse
// frozen entries, and shutdown must retain the same recording and free slots.
function checkRecordGate(r) {
  assert.equal(r.code, 0, 'record: guest exit');
  assert.equal(r.compilerClosed, true, 'record: compiler not closed');
  assert.equal(r.active, 0, 'record: active slots at exit');
  assert.ok(Number.isSafeInteger(r.installed) && r.installed > 0, 'record: no installed slots');
  assert.equal(r.released, r.installed, 'record: slot leak');
  assert.equal(r.reuse?.singleStep, true, 'record: memo configuration');
  assert.ok(r.reuse.emitted > 0 && r.reuse.emitted <= r.reuse.calls, 'record: invalid emitted count');
  assert.ok(r.reuse.bytes <= 32 * 1024 * 1024, 'record: memo over budget');
  const samples = r.samples;
  assert.ok(samples.at(-1).jitCalls <= r.reuse.calls, 'record: compiler calls exceed memo calls');
  assert.deepEqual(samples.map(s => s.stage), ['shell', 'python0', 'python1', 'python2', 'exit']);
  const first = samples[1].frontend;
  assert.ok(first?.recorded > 0 && first.decodes > 0, 'record: no first-launch records');
  for (const key of ['lookups', 'hits', 'diffPC', 'samePC'])
    assert.equal(first[key], 0, 'record: first-launch ' + key);
  let previous;
  for (const s of samples.slice(1)) {
    const f = s.frontend;
    assert.ok(f && f.configured, 'record: missing frontend configuration ' + s.stage);
    assert.equal(f.inv_ok, 1, 'record: invalid frontend invariant ' + s.stage);
    for (const key of ['reservedMaps', 'reservedBytes', 'lookups', 'hits', 'misses', 'decodes',
      'recorded', 'p2_recorded', 'record_rejects', 'diffPC', 'samePC'])
      assert.ok(Number.isSafeInteger(f[key]) && f[key] >= 0, 'record: invalid ' + s.stage + '.' + key);
    assert.ok(f.reservedMaps > 0 && f.reservedBytes > 0 && f.reservedBytes % 65536 === 0,
      'record: missing compiler mmap reservation ' + s.stage);
    assert.equal(f.lookups, f.hits + f.misses, 'record: lookup accounting ' + s.stage);
    assert.equal(f.hits, f.diffPC + f.samePC, 'record: PC accounting ' + s.stage);
    for (const key of ['recorded', 'p2_recorded', 'record_rejects'])
      assert.equal(f[key], first[key], 'record: writes after freeze ' + s.stage + '.' + key);
    if (previous) {
      for (const key of ['reservedMaps', 'reservedBytes', 'lookups', 'hits', 'misses', 'decodes', 'diffPC', 'samePC'])
        assert.ok(f[key] >= previous[key], 'record: counter decreased ' + s.stage + '.' + key);
      if (s.stage !== 'exit')
        assert.ok(f.diffPC > previous.diffPC, 'record: no different-PC hit ' + s.stage);
    }
    previous = f;
  }
}

// Serve the actual registry worker, with an empty edge cache for local CI.
const server = hosted
  ? null
  : (await import('../server.mjs')).serve(0, async (req, res) => {
      const pull = () => registry.fetch(
        new Request('http://127.0.0.1:' + server.address().port + req.url, { headers: req.headers }),
        {},
        { waitUntil() {} },
      );
      const pinned = paired && /^\/api\/oci\/library\/python\/(?:blobs|manifests)\/sha256:([a-f0-9]{64})$/.exec(req.url);
      const file = pinned && '.oci-python/' + pinned[1];
      const verified = (buf) => createHash('sha256').update(buf).digest('hex') === pinned[1];
      if (file) {
        const bytes = await readFile(file).catch(() => null);
        if (bytes && verified(bytes)) return res.end(bytes);
      }
      let response = await pull();
      if (file && !response.ok) {
        const edge = await fetch('https://playground.wasys.dev' + req.url, {
          headers: { 'X-Wasys-Image': '1' }, redirect:'error', signal:AbortSignal.timeout(20000),
        }).catch(() => null);
        if (edge?.ok) {
          await response.body?.cancel();
          response = edge;
        } else await edge?.body?.cancel();
      }
      for (const delay of [1000, 3000]) {
        if (response.status !== 502 || res.destroyed) break;
        await response.body?.cancel();
        await new Promise((done) => setTimeout(done, delay));
        response = await pull();
      }
      if (file && response.ok) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (!verified(bytes)) return res.writeHead(502).end('Pinned image digest mismatch');
        await mkdir('.oci-python', {recursive:true});
        await writeFile(file, bytes);
        return res.end(bytes);
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      Readable.fromWeb(response.body)
        .on('error', (err) => res.destroy(err))
        .pipe(res);
    });
if (server) await once(server, 'listening');
const url = hosted || 'http://127.0.0.1:' + server.address().port;
const chrome = await chromium.launch({ channel: 'chrome' });
const ctx = await chrome.newContext();
console.log(chrome.version(), app);
let digest;
async function run(mode) {
  const page = await ctx.newPage();
  const result = [];
  page.on('console', (m) => {
    if (m.type() === 'error') console.error('Browser', m.text().slice(0, 2600));
    if (m.text().startsWith('Image shutdown ')) result.push(JSON.parse(m.text().slice(15)));
  });
  page.on('requestfailed', (r) =>
    console.log('Request failed', new URL(r.url()).pathname.slice(0, 100), r.failure()?.errorText),
  );
  page.on('pageerror', (e) => console.error('PAGE', e.message));
  if (!hosted) {
    const worker = await readFile('dist/run/worker.mjs', 'utf8');
    assert.ok(worker.includes('imports.wafex = memo.imports;'));
    const control = compareSingleStep
      ? worker.replace('singleStepExactBytes: true', 'singleStepExactBytes: false')
      : worker.replace('imports.wafex = memo.imports;', 'imports.wafex = raw;');
    assert.notEqual(control, worker);
    await page.route('**/run/worker.mjs', async (route) =>
      route.fulfill({
        response: await route.fetch(),
        body: paired ? worker.replace("const profile = 'release';", "const profile = '" + mode + "';")
          : mode === 'base' ? control : worker,
      }),
    );
  }
  await page.addInitScript(() => {
    window.serial = '';
    window.events = [];
    const W = Worker;
    window.Worker = class extends W {
      constructor(...args) {
        super(...args);
        window.runtimeWorker = this;
        this.addEventListener('message', ({ data }) => {
          if (data.type === 'output') {
            window.serial += data.value.replaceAll('\r', '');
            window.events.push([window.serial.length, performance.now()]);
          }
        });
      }
    };
  });
  try {
    await page.goto(url + '/run/');
    await page.fill('#name', images[app]);
    await page
      .locator('details')
      .first()
      .evaluate((e) => (e.open = true));
    await page.fill('#args', '["/bin/sh","-l"]');
    const start = await page.evaluate(() => performance.now());
    await page.click('#run');
    const marker = async (needle, ms = 150000) => {
      await page.waitForFunction(
        (n) => window.serial.includes(n) || document.querySelector('#stage[data-mode=error]'),
        needle,
        { timeout: ms },
      );
      const time = await page.evaluate((n) => {
        const i = window.serial.indexOf(n);
        return i < 0 ? null : window.events.find((e) => e[0] >= i + n.length)[1];
      }, needle);
      assert.ok(time, await page.locator('#stage').innerText());
      return time;
    };
    const shellMs = Math.round((await marker('# ')) - start);
    async function sample(stage) {
      await page.evaluate((value) => window.runtimeWorker.postMessage({ type: 'sample', value }), stage);
    }
    if (paired) await sample('shell');
    async function send(cmd) {
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.insertText(cmd);
      const t = await page.evaluate(() => performance.now());
      await page.keyboard.press('Enter');
      return t;
    }
    const times = [];
    for (let i = 0; i < (app === 'postgres' ? 1 : 3); i++) {
      const task = cliWorkload ? cliTask :
        app === 'postgres'
          ? 'postgres --version'
          : app === 'python'
            ? "python3 -c 'print(sum(i*i for i in range(100000)))'"
            : 'for j in 1 2 3 4 5 6 7 8 9 10; do /bin/true || { j=0; break; }; done; test "$j" = 10';
      const t = await send(task + " && echo GOOD''" + i + " || echo FAIL''" + i);
      times.push(Math.round((await marker('GOOD' + i)) - t));
      if (cliWorkload) {
        const lines=await page.evaluate(()=>window.serial.split('\n'));
        assert.equal(lines.filter(line=>line===cliExpected).length,i+1,
          'Unexpected json.tool output after launch '+i);
      }
      if (paired) await sample('python' + i);
    }
    let hotMs, hotStart, hotEnd;
    if (process.env.OCI_H3 === '1' && !cliWorkload) {
      // The second input holds Python after HOTEND until the end snapshot.
      // Both reads occur outside the serial-timestamped interval.
      const hot = "f=lambda:sum(i*i for i in range(100000)); f(); print(\"HOT\"+\"BEGIN\",flush=True); input(); print(\"HOT\"+\"END\",sum(f() for _ in range(12)),flush=True); input()";
      async function hotSnapshot() {
        if (mode==='upstream') return null;
        const workers=page.workers().filter(w=>new URL(w.url()).pathname==='/run/worker.mjs');
        assert.equal(workers.length,1,'Expected one Linux runtime Worker');
        return workers[0].evaluate(()=>{
          if (typeof globalThis.readH3HotBackend!=='function') throw Error('Missing H3 hot counter hook');
          return globalThis.readH3HotBackend();
        });
      }
      await send("python3 -c '" + hot + "' && echo HOT''PASS");
      await marker('HOTBEGIN');
      hotStart=await hotSnapshot();
      const startHot=await send('1');
      hotMs=Math.round((await marker('HOTEND 3999940000200000'))-startHot);
      hotEnd=await hotSnapshot();
      await send('1');
      await marker('HOTPASS');
      assert.ok(hotMs>0);
    }
    await send('uname -m; exit');
    await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 90000 });
    const serial = await page.evaluate(() => window.serial);
    assert.match(serial, /\nx86_64\n/);
    assert.match(serial, /reboot: Power down/);
    if (app === 'postgres') assert.match(serial, /PostgreSQL\) 17\.\d+/);
    if (app === 'python') {
      if (cliWorkload)
        assert.equal(serial.split('\n').filter(line=>line===cliExpected).length,3,'Incomplete CLI output');
      else assert.equal(serial.match(/333328333350000/g)?.length, 3);
    }
    assert.equal(await page.locator('#stage').innerText(), 'Exited 0');
    assert.equal(result.length, 1);
    const r = result[0];
    if (compareSingleStep) {
      assert.equal(r.reuse.singleStep, mode === 'memo');
      assert.ok(r.reuse.bytes <= 32 * 1024 * 1024);
    }
    if (paired) {
      assert.equal(r.profile, mode);
      assert.equal(r.stock, mode === 'upstream');
      assert.deepEqual(r.samples.map((s) => s.stage), ['shell','python0','python1','python2','exit']);
    }
    if (mode !== 'upstream')
      assert.ok(r.compilerClosed && !r.active && r.installed > 0 && r.installed === r.released);
    if (paired && mode === 'record') checkRecordGate(r);
    if (process.env.OCI_H3 === '1') {
      assert.equal(r.h3, true);
      assert.equal(r.code, 0, 'Linux guest exit');
      if (h3Pins && !r.stock) {
        const variant=h3WarmAB ? (mode===h3WarmControlMode || mode===h3WarmMode ? 'candidate' : null) :
          mode===h3Variant ? 'original' : mode===h3CandidateMode ? 'candidate' : null;
        assert.ok(variant, 'Unexpected H3 compiler comparison mode');
        assert.equal(r.compiler?.variant,variant,'Worker compiler variant');
        assert.equal(r.compiler?.sha,h3Pins[variant],'Worker compiler bytes');
        assert.deepEqual(r.normalJit,{inlineTlb:true,hoistFastMem:true},'Normal JIT options');
        if (h3WarmAB) for (const sample of r.samples) {
          const j=sample.jitProof, c=sample.fallback;
          assert.equal(j?.maxBytes,60*1024*1024,'AP JIT byte budget');
          assert.equal(j?.maxEntries,15360,'AP JIT entry budget');
          assert.equal(c?.maxBytes,4*1024*1024,'AP cold byte budget');
          assert.equal(c?.maxEntries,1024,'AP cold entry budget');
          assert.ok(j.bytes+c.bytes<=64*1024*1024 && j.entries+c.entries<=16384,'AP total budget');
        }
      }
      if (h3WarmAB && mode===h3WarmMode) {
        const keys=['queries','offered','consumed','covered','regions','retried','grown','published'];
        let prev;
        for (const sample of r.samples) {
          const w=sample.warmTargets;
          assert.ok(w && keys.every(k=>Number.isSafeInteger(w[k]) && w[k]>=0 && (!prev || w[k]>=prev[k])),
            'Invalid warm counters '+sample.stage);
          prev=w;
        }
        assert.ok(r.warmTargets?.consumed>0 && r.warmTargets.covered>0 && r.warmTargets.regions>0 &&
          keys.every(k=>Number.isSafeInteger(r.warmTargets[k]) && r.warmTargets[k]>=prev[k]) &&
          r.samples[3].warmTargets.consumed>r.samples[0].warmTargets.consumed &&
          r.samples[3].warmTargets.covered>r.samples[0].warmTargets.covered,
          'Missing real FEX warm consumption and covered members');
      } else {
        assert.equal(r.warmTargets,undefined,'Unexpected warm target result');
        assert.ok(r.samples.every(s=>s.warmTargets===undefined),'Unexpected warm target sample');
      }
      r.hotMs = hotMs;
      const coldCounters=r.samples.slice(1,4).map((end,i)=>{
        const prev=r.samples[i];
        return {stage:end.stage,counters:r.stock
          ? {compiled:end.compiled-prev.compiled,failed:end.failed-prev.failed}
          : h3CounterDelta(prev,end)};
      });
      r.hotDelta={mode,...(h3RegionCoverage ? {diagnostic:'region-coverage',performanceAcceptance:false} : {}),
        workload:cliWorkload ? 'json-tool' : 'python-squares',hotMs,cold:coldCounters,
        hot:r.stock || cliWorkload ? null : h3CounterDelta(hotStart,hotEnd),
        guestMemoryCalls:null,
        guestMemoryCallsReason:'No per-access counter is exposed; kernelWrites counts kernel write events only',
        ...(r.stock ? {hotUnavailable:'Upstream does not expose Wafex backend counters'} : {})};
      console.log('H3_HOT_DELTA',JSON.stringify(r.hotDelta));
      const delta = r.samples.slice(1,4).map((end,i) => {
        const prev = r.samples[i];
        if (r.stock) return {compiled:end.compiled-prev.compiled};
        const diff = (a,b,names) => Object.fromEntries(names.map(name => [name,a[name]-b[name]]));
        return {
          ...(end.coldMemo ? diff(end.coldMemo,prev.coldMemo,['lookups','hits','staged','stored']) : {}),
          ...(end.portable ? diff(end.portable,prev.portable,['lookups','hits','maskEligible','farRecorded','farHits','badRequest','badHeader','badBody','noMask','bucketEvictions','storageBytes','pageCount','pageReuses','pageConflicts','pageFilledBytes',
            'recorded','bodyEligible','bodyDifferent','rejected','verified','mismatched','different','replayed','replayRejected']) : {}),
          ...(end.fallback ? {coldJit:diff(end.fallback,prev.fallback,['hits','moved','eligible','exact','replayed','recorded','rejected','bytes']),
            postRA:Object.entries(end.reasons).map(([k,v])=>[k,v-(prev.reasons[k]??0)])
              .sort((a,b)=>b[1]-a[1]).slice(0,16)} : {}),
          ...(end.pc ? {jit:diff(end.jitProof,prev.jitProof,['evictions','stored','hotEntries','hotBytes','inherited','inheritedMoved','hits','eligible','exact','replayed','moved']),
            exact:end.pc.plainExact ? diff(end.pc.plainExact,prev.pc.plainExact,['hits','installedHits','misses','admissionRejects','entries','held','reused','busyFallbacks','ineligible']) : null,
            resident:end.pc.residentPolicy ? diff(end.pc.residentPolicy,prev.pc.residentPolicy,
              ['hits','admissions','evictions','rejects','promotions','hot','idleCold']) : null,
            modules:diff(end.pc,prev.pc,['hits','moved','misses','plain','evictions','admissionRejects','instances','compiles','reused','movedReuse','stateful','retained'])} : {}),
          ...diff(end.preRA,prev.preRA,['totalFrontendDecodes','totalRARuns','exportHits','lowerCalls']),
          ...(end.warm ? {early:end.early-prev.early,warm:diff(end.warm,prev.warm,['hits','verified','replayed','different'])} : {}),
          region:diff(end.region,prev.region,['built','blocks','multi','insns','bytes','wide','staged']),
          ...(end.regionCoverage ? {regionCoverage:regionCoverageDelta(prev.regionCoverage,end.regionCoverage)} : {}),
          ...(end.stageFixed ? {stageFixed:diff(end.stageFixed,prev.stageFixed,['regions','attempted','staged','rejected','installed','hints','reused'])} : {}),
          ...(end.alignedProof ? {aligned:diff(end.alignedProof,prev.alignedProof,
            ['priorRejected','stageSkipped','stageRejected','staged','replayStaged','verified','replayed','moved'])} : {}),
          nr:end.backend.nr,
          cirEvictions:end.portable ? end.portable.evictions-prev.portable.evictions : 0,
          retireCount:end.backend.retireCount-prev.backend.retireCount,
          retirement:end.backend.retireCount===prev.backend.retireCount ? [] :
            end.backend.retireTrace.slice(prev.backend.retireCount-end.backend.retireCount),
          frameFunnel:end.backend.frameFunnel.map((n,i)=>n-prev.backend.frameFunnel[i]),
          ...diff(end.backend,prev.backend,['asSwitch','allEvents','kernelWrites','signalRedirect','pfnOverflow','writeOverflow','installed','marked','rebound','frameRejected','detached','rechecked','evictions','invalidations','dispatches','tailHits','flushAll','rebind',
            'chainHits','chainHintHits','crossPageHits']),
          ...diff(end.stats,prev.stats,['promotedEntries','insnsExecuted','authRejects']),
        };
      });
      if (h3RegionCoverage && mode===h3CandidateMode)
        assert.ok(r.regionCoverage?.clears && r.regionCoverage.valid>0 && !r.regionCoverage.invalid &&
          !r.regionCoverage.entries && !r.regionCoverage.storageBytes && !r.regionCoverage.nodes &&
          !r.regionCoverage.indexedNodes,'Incomplete region coverage cleanup');
      else assert.equal(r.regionCoverage,undefined,'Unexpected region coverage arm');
      const alignedArm=mode===h3CandidateMode || (h3WarmAB &&
        (mode===h3WarmControlMode || mode===h3WarmMode));
      if (h3AlignedOrigin && alignedArm)
        assert.ok(r.alignedProof?.ready && r.alignedProof.released && r.alignedProof.replayed>0 &&
          r.alignedProof.moved>0 && r.alignedProof.replayStaged>0 && !r.alignedProof.priorRejected,
          'Incomplete aligned origin evidence');
      else assert.equal(r.alignedProof,undefined,'Unexpected aligned origin arm');
      if ((h3StageFixed || h3AlignedOrigin) && alignedArm)
        assert.ok(r.stageFixed && r.stageFixed.attempted===r.stageFixed.staged+r.stageFixed.rejected,
          'Incomplete fixed entry staging evidence');
      else assert.equal(r.stageFixed,undefined,'Unexpected fixed entry staging arm');
      // These are aggregate fixed-region counters. They do not attribute a
      // validated lookup to a particular warm target or prove guest retirement.
      const fixedOutcome=f=>({certifiedRegions:f.installed,indexCandidates:f.hints,
        validatedLookups:f.reused,rejectedAfterIndex:f.hints-f.reused});
      const fixedDelta=(a,b)=>{
        const now=fixedOutcome(a), before=fixedOutcome(b);
        const delta=Object.fromEntries(Object.keys(now).map(k=>[k,now[k]-before[k]]));
        assert.ok(Object.values(delta).every(n=>Number.isSafeInteger(n) && n>=0),'Invalid fixed lookup delta');
        return delta;
      };
      let warmAdmission;
      if (h3WarmAB && alignedArm) {
        const w=r.stageFixed.warm, keys=['offered','certified','reused','regions','queries'];
        assert.ok(w && keys.every(k=>Number.isSafeInteger(w[k]) && w[k]>=0),'Missing warm kernel ABI');
        if (mode===h3WarmControlMode) assert.ok(keys.every(k=>w[k]===0),'Warm control was active');
        else assert.equal(w.offered,r.warmTargets.offered,'Warm kernel/producer offer mismatch');
        const deltas=r.samples.slice(1,4).map((s,i)=>({stage:s.stage,
          ...Object.fromEntries(keys.map(k=>[k,s.stageFixed.warm[k]-r.samples[i].stageFixed.warm[k]]))}));
        assert.ok(deltas.every(d=>keys.every(k=>Number.isSafeInteger(d[k]) && d[k]>=0)),
          'Invalid warm admission deltas');
        const workloadHits=r.samples[3].stageFixed.warm.reused-r.samples[0].stageFixed.warm.reused;
        warmAdmission={...w,workloadHits,delta:deltas,
          status:mode===h3WarmControlMode ? 'disabled' : !w.reused ? 'ineffective-no-validated-warm-lookup' :
            !workloadHits ? 'startup-only-no-workload-hit' : 'validated-workload-lookups'};
        console.log('H3_WARM_ADMISSION',JSON.stringify({mode,...warmAdmission}));
      }
      console.log('H3_ROUND', JSON.stringify({mode,...(cliWorkload ? {workload:'json-tool'} : {}),
        ...(h3RegionCoverage ? {diagnostic:'region-coverage',performanceAcceptance:false} : {}),
        ...(h3WarmAB ? {experiment:'warm-targets'} :
          h3AlignedOrigin ? {diagnostic:'aligned-origin',performanceAcceptance:false} :
          h3StageFixed ? {diagnostic:'stage-fixed-entries',performanceAcceptance:false} : {}),
        shellMs,times,hotMs,delta,compiler:r.compiler,normalJit:r.normalJit,
        ...(r.regionCoverage ? {regionCoverageEnd:r.regionCoverage} : {}),
        ...(r.stageFixed ? {stageFixedEnd:r.stageFixed} : {}),
        ...(r.stageFixed ? {fixedOutcomeScope:'all-fixed-regions',fixedOutcomeEnd:fixedOutcome(r.stageFixed),
          fixedOutcomeDelta:r.samples.slice(1,4).map((s,i)=>({stage:s.stage,
            ...fixedDelta(s.stageFixed,r.samples[i].stageFixed)}))} : {}),
        ...(r.alignedProof ? {alignedProofEnd:r.alignedProof} : {}),
        ...(warmAdmission ? {warmAdmission,
          ...(mode===h3WarmMode && !warmAdmission.workloadHits ? {performanceAcceptance:false} : {})} : {}),
        ...(h3WarmFunnel && alignedArm ? {warmFunnel:warmFunnelReport(r.samples)} : {}),
        ...(r.warmTargets ? {warmTargetsEnd:r.warmTargets,
          warmTargetsDelta:r.samples.slice(1,4).map((s,i)=>({stage:s.stage,
            ...Object.fromEntries(Object.keys(s.warmTargets).map(k=>[k,s.warmTargets[k]-r.samples[i].warmTargets[k]]))}))} : {}),
        installed:r.installed,released:r.released}));
      if (r.stageFixed) {
        console.log('H3_RESIDENT_CHECK', JSON.stringify(r.stageFixed));
        assert.ok(r.stageFixed.installed>0 && r.stageFixed.hints>=r.stageFixed.reused && r.stageFixed.reused>0,
          'No verified resident FEX entry reuse');
      }
    }
    if (paired && !r.stock && !r.h3) {
      for (const key of ['emitted','calls','hits','hints','evicted']) {
        let previous = 0;
        for (const s of r.samples) {
          assert.ok(Number.isSafeInteger(s.memo[key]) && s.memo[key] >= previous, s.stage + ': ' + key);
          previous = s.memo[key];
        }
        assert.equal(previous, r.reuse[key], 'exit ' + key);
      }
      // calls are compiler invocations, emitted counts memo blocks, and hits,
      // decodes and diffPC are frontend counters. reservedBytes is the retained
      // gauge at the end of the launch; the other metrics are interval deltas.
      for (let i = 1; i <= 3; ++i) {
        const s = r.samples[i], prev = r.samples[i - 1];
        const delta = (a, b) => Number.isSafeInteger(a) && Number.isSafeInteger(b) ? b - a : null;
        const sync=s.wildcard.sync;
        assert.equal(s.backend.pollOverflows, 0);
        assert.equal(s.wildcard.quality.pendingOverflows, 0);
        console.log(JSON.stringify({ type:'PYTHON_ROUND', mode, round:i, wildcardMode:4,
          bulkRetired:delta(prev.wildcard.sync.flushAll,sync.flushAll),
          rebound:delta(prev.backend.rebind,s.backend.rebind),
          calls:delta(prev.jitCalls, s.jitCalls), emitted:delta(prev.emitted, s.emitted),
          hits:delta(prev.frontend?.hits, s.frontend?.hits),
          decodes:delta(prev.frontend?.decodes, s.frontend?.decodes),
          diffPC:delta(prev.frontend?.diffPC, s.frontend?.diffPC),
          reservedBytes:s.frontend?.reservedBytes ?? null }));
      }
      if (mode === 'install') {
        console.log('INSTALL_METRICS', JSON.stringify(r.samples.map(({stage,moduleReuse:m},i) => {
          const prev = r.samples[i-1]?.moduleReuse;
          return {stage, calls:m.installs-(prev?.installs??0), hits:m.hits-(prev?.hits??0),
            constructs:m.constructs-(prev?.constructs??0), evictions:m.evictions-(prev?.evictions??0),
            bytes:m.bytes,entries:m.entries};
        })));
      } else if (mode === 'linked' || mode === 'linked-base') {
        r.linkedSummary = summarizeLinkedResults(r, times);
        console.log('LINKED_BLOCK_RESULTS', mode, JSON.stringify(r.linkedSummary));
      } else console.log('PYTHON_COMPILE_DELTA', mode, JSON.stringify(r.samples.slice(1,4).map((s,i) => {
        const prev = r.samples[i];
        return { stage:s.stage, ms:times[i], calls:s.jitCalls-prev.jitCalls,
          emitted:s.emitted-prev.emitted, memoHits:s.memo.hits-prev.memo.hits,
          samePC:s.frontend.samePC-prev.frontend.samePC, diffPC:s.frontend.diffPC-prev.frontend.diffPC };
      })));
    }
    if (digest) {
      assert.equal(r.id, digest);
      assert.equal(r.received, 0);
    } else digest = r.id;
    if (paired) await appendFile('python.jsonl', JSON.stringify({ mode,
      ...(cliWorkload ? {workload:'json-tool'} : {}), shellMs, times, ...r }) + '\n');
    console.log('EXEC_RESULT', JSON.stringify({ app, mode, shellMs, times, ...r }), serial.slice(-185));
    return r;
  } finally {
    console.log(
      'END',
      await page.locator('#stage').textContent(),
      await page.evaluate(() => window.serial.slice(-340)),
    );
    await page.close();
  }
}
try {
  if (paired) {
    const failures = [];
    const linkedRuns = [];
    const compilerEvidence=new Map();
    const modes = process.env.OCI_H3 === '1' ? (h3WarmAB ? ['upstream',h3WarmControlMode,h3WarmMode] :
      ['upstream',h3Variant,h3CandidateMode])
      : process.env.OCI_INSTALL === '1' ? ['upstream','linked-base','install'] : process.env.OCI_LINKED === '1'
      ? ['upstream','linked-base','linked'] : ['upstream', 'drain', 'record'];
    if (process.env.CPU_PROFILE === 'reverse') modes.reverse();
    for (const mode of modes) {
      try {
        const record = await run(mode);
        if (h3Pins && mode !== 'upstream') {
          const evidenceKey=h3WarmAB ? mode : record.compiler?.variant;
          assert.ok(record.compiler && !compilerEvidence.has(evidenceKey), 'Duplicate compiler result');
          compilerEvidence.set(evidenceKey,record.compiler.sha);
        }
        if (record.linkedSummary) linkedRuns.push(record.linkedSummary);
      } catch (e) {
        console.error('FAILED', mode, e.message);
        failures.push(e);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Incomplete comparison');
    if (h3Pins) {
      assert.equal(compilerEvidence.size,2,'Missing compiler comparison arm');
      if (h3WarmAB) {
        assert.equal(compilerEvidence.get(h3WarmControlMode),h3Pins.candidate,'AP compiler');
        assert.equal(compilerEvidence.get(h3WarmMode),h3Pins.candidate,'Warm AP compiler');
      } else {
        assert.equal(compilerEvidence.get('original'),h3Pins.original);
        assert.equal(compilerEvidence.get('candidate'),h3Pins.candidate);
        assert.notEqual(compilerEvidence.get('original'),compilerEvidence.get('candidate'));
      }
    }
    if (process.env.OCI_LINKED === '1')
      console.log('LINKED_BLOCK_COMPARISON', JSON.stringify(summarizeLinkedRuns(linkedRuns)));
  } else if (hosted) {
    const r = await run('hosted');
    assert.ok(r.reuse.emitted > 0 && r.reuse.hits > 0);
  } else {
    const a = await run('base'),
      b = await run('memo');
    if (app !== 'postgres') {
      const c = await run('memo'),
        d = await run('base');
      assert.ok(b.reuse.hits > 0 && c.reuse.hits > 0);
      if (compareSingleStep) {
        console.log('SINGLE_STEP_OUTPUTS', app, JSON.stringify({
          control: [a.reuse.emitted, d.reuse.emitted],
          candidate: [b.reuse.emitted, c.reuse.emitted],
        }));
      } else assert.ok(b.reuse.emitted + c.reuse.emitted < a.reuse.emitted + d.reuse.emitted);
    }
  }
} finally {
  await chrome.close();
  server?.close();
}
