// SPDX-License-Identifier: MIT
import { chromium } from 'playwright-core';
import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { appendFile, readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import registry from '../registry.mjs';
import {summarizeLinkedResults, summarizeLinkedRuns} from './linked-results.mjs';
import {installUpstreamHotRegistry} from './worker-hot-profile.mjs';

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
const hotAttribution = process.env.H3_HOT_ATTRIBUTION === '1';
const startProfileRound=Number(process.env.WAFEX_H3_START_PROFILE ?? '0');
assert.ok([0,1,3].includes(startProfileRound),'WAFEX_H3_START_PROFILE must be 1 or 3');
if (paired) assert.ok(!hosted && app === 'python');
if (hotAttribution) assert.ok(paired && !hosted && app==='python' && process.env.OCI_H3==='1',
  'Hot attribution requires the local H3 Python workload');
if (startProfileRound) assert.ok(paired && !hosted && app==='python' &&
  process.env.OCI_H3==='1' && !hotAttribution,
  'Start profiling requires local H3 Python and a separate diagnostic run');
const compareSingleStep = !hosted && process.env.COMPARE_SINGLE_STEP === '1';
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
async function run(requestedMode) {
  // This diagnostic boot never affects the original upstream or H3 timings.
  const upstreamProfile=requestedMode==='upstream-profile';
  const mode=upstreamProfile ? 'upstream' : requestedMode;
  const sampleHot=hotAttribution && (mode!=='upstream' || upstreamProfile);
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
    if (hotAttribution) assert.ok(worker.includes("const profile = 'release';"));
    await page.route('**/run/worker.mjs', async (route) => {
      let body=paired ? worker.replace("const profile = 'release';", "const profile = '" + mode + "';" +
        ((sampleHot || startProfileRound) && !upstreamProfile ? ' globalThis.h3HotAttribution=true;' : ''))
        : mode === 'base' ? control : worker;
      if (upstreamProfile) {
        const anchor='extraImports(imports, kernel) {';
        assert.equal(body.split(anchor).length,2,'Missing upstream import hook');
        body=body.replace(anchor,anchor+'\n        ('+installUpstreamHotRegistry.toString()+')(imports);');
      }
      await route.fulfill({response:await route.fetch(),body});
    });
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
    async function send(cmd, beforeEnter=null) {
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.insertText(cmd);
      if (beforeEnter) await beforeEnter();
      const t = await page.evaluate(() => performance.now());
      await page.keyboard.press('Enter');
      return t;
    }
    const times = [];
    for (let i = 0; i < (app === 'postgres' ? 1 : 3); i++) {
      const task =
        app === 'postgres'
          ? 'postgres --version'
          : app === 'python'
            ? "python3 -c 'print(sum(i*i for i in range(100000)))'"
            : 'for j in 1 2 3 4 5 6 7 8 9 10; do /bin/true || { j=0; break; }; done; test "$j" = 10';
      let profiler;
      try {
        if (startProfileRound===i+1)
          profiler=await (await import('./worker-start-profile.mjs')).profileStartWorker(chrome,i+1);
        const t=await send(task + " && echo GOOD''" + i + " || echo FAIL''" + i,
          profiler ? ()=>profiler.start() : null);
        const elapsed=Math.round((await marker('GOOD' + i)) - t);
        times.push(elapsed);
        if (profiler) await profiler.stop(elapsed);
      } finally {
        if (profiler) await profiler.close();
      }
      if (paired) await sample('python' + i);
    }
    let hotMs;
    if (process.env.OCI_H3 === '1' && !startProfileRound) {
      // One more process, with a warm-up outside the interval. Serial timestamps
      // come from the browser. Split markers so terminal echo cannot match.
      // The optional probe prints only executable file names and mapping
      // ranges for this guest process, before the sampled interval.
      const mapsProbe='import os,json; _maps=[[*p[0].split("-"),p[2],os.path.basename(p[5].strip())] for l in open("/proc/self/maps") if len(p:=l.split(None,5))==6 and "x" in p[1] and p[5].startswith("/")][:256]; print("H3"+"MAPS "+json.dumps(_maps,separators=(",",":")),flush=True); ';
      // Time the original interval first, then sample the identical second
      // interval. Profiler overhead is excluded from hotMs.
      const hot = sampleHot ?
        'f=lambda:sum(i*i for i in range(100000)); f(); print("HOT"+"BEGIN",flush=True); print("HOT"+"END",sum(f() for _ in range(12)),flush=True); ' +
          mapsProbe + 'print("WAIT"+"PROFILE",flush=True); input(); print("PROF"+"BEGIN",flush=True); print("PROF"+"END",sum(f() for _ in range(12)),flush=True); input()' :
        "f=lambda:sum(i*i for i in range(100000)); f(); print(\"HOT\"+\"BEGIN\",flush=True); print(\"HOT\"+\"END\",sum(f() for _ in range(12)),flush=True)";
      await send("python3 -c '" + hot + "' && echo HOT''PASS");
      let profiler, maps;
      try {
        const startHot = await marker('HOTBEGIN');
        hotMs = Math.round((await marker('HOTEND 3999940000200000')) - startHot);
        if (sampleHot) {
          await marker('WAITPROFILE');
          const line=await page.evaluate(()=>{
            const i=window.serial.lastIndexOf('H3MAPS ');
            return i<0 ? null : window.serial.slice(i+7).split('\n',1)[0];
          });
          assert.ok(line,'Missing guest executable mappings');
          maps=JSON.parse(line);
          assert.ok(Array.isArray(maps) && maps.length>0 && maps.length<=256 &&
            maps.every(r=>Array.isArray(r) && r.length===4 &&
              r.slice(0,3).every(v=>typeof v==='string' && /^[0-9a-f]+$/i.test(v)) &&
              typeof r[3]==='string'),'Invalid guest executable mappings');
          profiler=await (await import('./worker-hot-profile.mjs')).profileHotWorker(chrome,mode,
            upstreamProfile ? 'upstream-profile' : mode);
          await profiler.start();
          await page.keyboard.press('Enter');
          await marker('PROFEND 3999940000200000');
          await profiler.stop(maps);
          await page.keyboard.press('Enter');
        }
      } finally {
        if (profiler) await profiler.close();
      }
      await marker('HOTPASS');
      assert.ok(hotMs > 0);
    }
    await send('uname -m; exit');
    await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 90000 });
    const serial = await page.evaluate(() => window.serial);
    assert.match(serial, /\nx86_64\n/);
    assert.match(serial, /reboot: Power down/);
    if (app === 'postgres') assert.match(serial, /PostgreSQL\) 17\.\d+/);
    if (app === 'python') assert.equal(serial.match(/333328333350000/g)?.length, 3);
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
    if (upstreamProfile) {
      assert.equal(r.h3,true);
      assert.equal(r.code,0,'Linux guest exit');
    }
    if (process.env.OCI_H3 === '1' && !upstreamProfile) {
      assert.equal(r.h3, true);
      assert.equal(r.code, 0, 'Linux guest exit');
      r.hotMs = hotMs;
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
          ...(end.pc ? {jit:diff(end.jitProof,prev.jitProof,['hits','eligible','exact','replayed','moved']),
            modules:diff(end.pc,prev.pc,['hits','moved','misses','plain','evictions','admissionRejects','instances','compiles'])} : {}),
          ...diff(end.preRA,prev.preRA,['totalFrontendDecodes','totalRARuns','exportHits','lowerCalls']),
          ...(end.warm ? {early:end.early-prev.early,warm:diff(end.warm,prev.warm,['hits','verified','replayed','different'])} : {}),
          nr:end.backend.nr,
          cirEvictions:end.portable ? end.portable.evictions-prev.portable.evictions : 0,
          ...diff(end.backend,prev.backend,['asSwitch','allEvents','kernelWrites','signalRedirect','pfnOverflow','writeOverflow','installed','evictions','invalidations','dispatches','tailHits','flushAll','rebind',
            'chainHits','chainHintHits','crossPageHits']),
          ...diff(end.stats,prev.stats,['promotedEntries','insnsExecuted','authRejects']),
        };
      });
      if (!startProfileRound)
        console.log('H3_ROUND', JSON.stringify({mode,shellMs,times,hotMs,delta,installed:r.installed,released:r.released}));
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
    if (paired && !upstreamProfile && !startProfileRound)
      await appendFile('python.jsonl', JSON.stringify({ mode, shellMs, times, ...r }) + '\n');
    if (!upstreamProfile && !startProfileRound)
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
    const modes = startProfileRound ? ['prefix-64'] : process.env.OCI_H3 === '1' ?
      ['upstream','prefix-64']
      : process.env.OCI_INSTALL === '1' ? ['upstream','linked-base','install'] : process.env.OCI_LINKED === '1'
      ? ['upstream','linked-base','linked'] : ['upstream', 'drain', 'record'];
    if (hotAttribution) modes.push('upstream-profile');
    if (process.env.CPU_PROFILE === 'reverse') modes.reverse();
    for (const mode of modes) {
      try {
        const record = await run(mode);
        if (record.linkedSummary) linkedRuns.push(record.linkedSummary);
      } catch (e) {
        console.error('FAILED', mode, e.message);
        failures.push(e);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Incomplete comparison');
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
