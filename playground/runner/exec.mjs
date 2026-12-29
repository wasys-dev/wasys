// SPDX-License-Identifier: MIT
import { chromium } from 'playwright-core';
import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { appendFile, readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import registry from '../registry.mjs';

const app = process.argv[2];
const images = {
  alpine: 'alpine:3.24',
  debian: 'debian:13-slim',
  python: 'python@sha256:126f2210ebec7ff8255c04c07ffe01d28b3bbce1bad53db9eb07291d26515b42',
  postgres: 'postgres:17-alpine',
};
assert.ok(Object.hasOwn(images, app));
const hosted = process.env.PLAYGROUND_URL;
const z4Pressure = process.env.Z4_PRESSURE === '1';
const paired = process.env.OCI_RUNTIME_PAIRS === '1' || z4Pressure;
if (paired) assert.ok(!hosted && app === 'python');
const compareSingleStep = !hosted && !paired && process.env.COMPARE_SINGLE_STEP === '1';
const zProfiles = ['z0', 'z1', 'z2', 'z4'];
const zResults = new Map();

function counter(value, label) {
  assert.ok(Number.isSafeInteger(value) && value >= 0, 'invalid counter: ' + label);
  return value;
}

function measureZ(mode, samples, times) {
  const counts = samples.slice(0, 4).map((s) => ({
    flushAll: counter(s.backend?.flushAll, mode + '.' + s.stage + '.flushAll'),
    jitCalls: counter(s.jitCalls, mode + '.' + s.stage + '.jitCalls'),
    decodes: counter(s.decodes, mode + '.' + s.stage + '.decodes'),
    pollOverflows: counter(s.backend?.pollOverflows, mode + '.' + s.stage + '.pollOverflows'),
  }));
  for (let i = 0; i < counts.length; ++i) {
    assert.equal(counts[i].pollOverflows, 0, mode + ': poll overflow');
    if (i) for (const key of Object.keys(counts[i]))
      assert.ok(counts[i][key] >= counts[i-1][key], mode + ': counter decreased: ' + key);
  }
  for (const key of ['jitCalls', 'decodes']) {
    const exit = counter(samples[4][key], mode + '.exit.' + key);
    assert.ok(exit >= counts[3][key], mode + ': counter decreased at exit: ' + key);
  }
  const delta = Object.fromEntries(Object.keys(counts[0]).map(key => [key, counts[3][key] - counts[0][key]]));
  assert.ok(delta.jitCalls > 0, mode + ': no compiler calls');
  assert.ok(times.length === 3 && times.every(t => Number.isFinite(t) && t >= 0));
  return {mode, ...delta, medianMs:[...times].sort((a,b) => a-b)[1]};
}
// Slot counters are read from the guest's slot manager before shutdown.
// Full rejects detect failed allocations between samples. A transient full
// pool with no allocation attempt is visible only if sampled at that point.
function measurePressure(row, times, freshOutputs) {
  const stages = ['shell', ...Array.from({ length: 6 }, (_, i) => 'python' + i), 'exit'];
  assert.deepEqual(row.samples.map(s => s.stage), stages, 'pressure stages');
  assert.equal(times.length, 6);
  assert.ok(times.every(t => Number.isFinite(t) && t >= 0));
  assert.deepEqual(freshOutputs, [1, 1, 1, 1, 1, 1], 'fresh Python results');
  const counts = row.samples.slice(0, 7).map(s => {
    const slots = s.slots;
    assert.ok(slots, s.stage + ': missing slot counters');
    for (const key of ['capacity', 'active', 'installed', 'released', 'installFailures',
      'staleRejects', 'fullRejects', 'badArgs']) counter(slots[key], s.stage + '.' + key);
    assert.ok(slots.capacity > 0 && slots.active <= slots.capacity, s.stage + ': invalid capacity');
    assert.equal(slots.installed, slots.active + slots.released, s.stage + ': slot accounting');
    assert.equal(slots.badArgs, 0, s.stage + ': invalid slot arguments');
    return { stage: s.stage, ...slots, jitCalls: counter(s.jitCalls, s.stage + '.jitCalls'),
      cacheHits: counter(s.backend?.hits, s.stage + '.cacheHits'),
      cacheMisses: counter(s.backend?.misses, s.stage + '.cacheMisses'),
      linkedHits: counter(s.linkedHits, s.stage + '.linkedHits') };
  });
  const stagesOut = counts.map((s, i) => {
    const prev = counts[i - 1];
    if (prev) {
      assert.equal(s.capacity, prev.capacity, 'slot capacity changed');
      for (const key of ['installed', 'released', 'installFailures', 'staleRejects', 'fullRejects',
        'jitCalls', 'cacheHits', 'cacheMisses', 'linkedHits'])
        assert.ok(s[key] >= prev[key], s.stage + ': counter decreased: ' + key);
    }
    const delta = prev ? Object.fromEntries(['installed', 'released', 'fullRejects', 'jitCalls',
      'cacheHits', 'cacheMisses', 'linkedHits'].map(key => [key, s[key] - prev[key]])) : null;
    const atCapacity = s.active === s.capacity;
    return { ...s, atCapacity, saturated: atCapacity || s.fullRejects > 0,
      freshOutputs: i ? freshOutputs[i - 1] : null, delta };
  });
  const last = counts.at(-1);
  const exit = { active: row.active, installed: row.installed, released: row.released,
    compilerClosed: row.compilerClosed, code: row.code };
  assert.equal(exit.active, 0, 'pressure shutdown active slots');
  assert.equal(exit.installed, exit.released, 'pressure shutdown slot leak');
  assert.ok(exit.installed >= last.installed && exit.released >= last.released,
    'pressure shutdown counters decreased');
  assert.equal(exit.compilerClosed, true);
  assert.equal(exit.code, 0);
  return { stages: stagesOut, peakSampledActive: Math.max(...counts.map(s => s.active)),
    capacity: last.capacity, saturated: stagesOut.some(s => s.saturated),
    freshOutputs, times, shutdown: exit };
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
  const pressureRun = z4Pressure && mode === 'z4';
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.error('Browser', m.text().slice(0, 210));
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
    window.shutdowns = [];
    const progress = {};
    const W = Worker;
    window.Worker = class extends W {
      constructor(...args) {
        super(...args);
        window.runtimeWorker = this;
        this.addEventListener('message', ({ data }) => {
          if (data.type === 'progress') Object.assign(progress, data.value);
          // Read the structured message directly; console text can be truncated
          // when the z2 diagnostic contains a large delta.
          if (data.type === 'done') window.shutdowns.push({ ...progress, ...data.value });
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
    if (paired) await sample(pressureRun ? 'shell-pressure' : 'shell');
    async function send(cmd) {
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.insertText(cmd);
      const t = await page.evaluate(() => performance.now());
      await page.keyboard.press('Enter');
      return t;
    }
    const times = [];
    const freshOutputs = [];
    for (let i = 0; i < (pressureRun ? 6 : app === 'postgres' ? 1 : 3); i++) {
      const task =
        app === 'postgres'
          ? 'postgres --version'
          : app === 'python'
            ? "python3 -c 'print(sum(i*i for i in range(100000)))'"
            : 'for j in 1 2 3 4 5 6 7 8 9 10; do /bin/true || { j=0; break; }; done; test "$j" = 10';
      const offset = pressureRun ? await page.evaluate(() => window.serial.length) : 0;
      const t = await send(task + " && echo GOOD''" + i + " || echo FAIL''" + i);
      times.push(Math.round((await marker('GOOD' + i, pressureRun ? 300000 : 150000)) - t));
      if (pressureRun) {
        const output = await page.evaluate(n => window.serial.slice(n), offset);
        const n = output.split('\n').filter(line => line.trim() === '333328333350000').length;
        freshOutputs.push(n);
        assert.equal(n, 1, 'Python round ' + i + ': missing or repeated fresh output');
      }
      if (paired) await sample('python' + i);
    }
    await send('uname -m; exit');
    await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 90000 });
    const serial = await page.evaluate(() => window.serial);
    assert.match(serial, /\nx86_64\n/);
    assert.match(serial, /reboot: Power down/);
    if (app === 'postgres') assert.match(serial, /PostgreSQL\) 17\.\d+/);
    if (app === 'python') assert.equal(serial.match(/333328333350000/g)?.length, pressureRun ? 6 : 3);
    assert.equal(await page.locator('#stage').innerText(), 'Exited 0');
    const result = await page.evaluate(() => window.shutdowns);
    assert.equal(result.length, 1, 'missing or repeated shutdown');
    const r = result[0];
    assert.equal(r.code, 0, 'guest did not exit cleanly');
    counter(r.received, 'received');
    if (compareSingleStep) {
      assert.equal(r.reuse.singleStep, mode === 'memo');
      assert.ok(r.reuse.bytes <= 32 * 1024 * 1024);
    }
    if (paired) {
      assert.equal(r.profile, mode);
      assert.equal(r.stock, mode === 'upstream');
      assert.deepEqual(r.samples.map((s) => s.stage), pressureRun
        ? ['shell','python0','python1','python2','python3','python4','python5','exit']
        : ['shell','python0','python1','python2','exit']);
      if (mode === 'upstream') {
        for (const s of r.samples) {
          assert.equal(s.enabled, true, 'upstream JIT disabled');
          assert.equal(s.failed, 0, 'upstream JIT failed');
          counter(s.compiled, 'upstream.compiled');
        }
        assert.ok(r.samples[3].compiled > 0, 'upstream has no compiled blocks');
      } else {
        assert.equal(r.compilerClosed, true, 'compiler not closed');
        assert.equal(r.active, 0, 'active slots at shutdown');
        assert.ok(counter(r.installed, mode + '.installed') > 0);
        assert.equal(r.released, r.installed, 'slot leak');
        assert.equal(r.reuse?.singleStep, true, mode + ': linked memo configuration');
        for (const key of ['calls','emitted','hits','hints','evicted','bytes']) counter(r.reuse[key], mode + '.memo.' + key);
        assert.ok(r.reuse.emitted > 0 && r.reuse.emitted <= r.reuse.calls && r.reuse.hits > 0,
          mode + ': linked memo inactive');
        assert.ok(r.reuse.bytes <= 32 * 1024 * 1024, mode + ': linked memo over budget');
      }
    }
    if (mode !== 'upstream')
      assert.ok(r.compilerClosed && !r.active && r.installed > 0 && r.installed === r.released);
    if (digest) {
      assert.equal(r.id, digest);
      assert.equal(r.received, 0);
    } else digest = r.id;
    if (pressureRun) {
      assert.ok(typeof r.id === 'string' && r.id.length > 0, 'missing pressure image identity');
      // A single cold VM may download its image; later arms normally reuse it.
    }
    const pressureSummary = pressureRun ? measurePressure(r, times, freshOutputs) : null;
    const summary = paired && !pressureRun && zProfiles.includes(mode) ? measureZ(mode, r.samples, times) : null;
    if (paired) await appendFile('python.jsonl', JSON.stringify({ mode, shellMs, times, ...r,
      ...(pressureRun ? { pressure: pressureSummary } : {}) }) + '\n');
    if (pressureSummary) {
      console.log('Z4_PRESSURE_RESULT', JSON.stringify(pressureSummary));
      assert.equal(pressureSummary.saturated, false, 'Z4 slot pool reached capacity');
    }
    if (summary) {
      zResults.set(mode, summary);
      console.log('Z_PROFILE_RESULT', JSON.stringify(summary));
      console.log('Z_ATTRIBUTION', mode, JSON.stringify(r.z2Delta));
    }
    // Keep the complete diagnostic in python.jsonl without flooding CI logs.
    const printable = JSON.stringify({ app, mode, shellMs, times, ...r }, (key, value) =>
      paired && (key === 'z2Delta' || key === 'z4PressureDelta' || key === 'z2') ? '[see python.jsonl]' : value);
    console.log('EXEC_RESULT', printable, serial.slice(-185));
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
  if (paired && z4Pressure) {
    await run('z4');
  } else if (paired) {
    const failures = [];
    const modes = ['upstream', ...zProfiles];
    if (process.env.CPU_PROFILE === 'reverse') modes.reverse();
    for (const mode of modes) {
      try {
        await run(mode);
      } catch (e) {
        console.error('FAILED', mode, e.message);
        failures.push(e);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Incomplete comparison');
    assert.equal(zResults.size, zProfiles.length, 'missing Z profile results');
    const baseline = zResults.get('z0');
    console.log('Z_PROFILE_COMPARISON', JSON.stringify(zProfiles.map(mode => {
      const r = zResults.get(mode);
      const minusZ0 = Object.fromEntries(['flushAll','jitCalls','decodes','pollOverflows','medianMs']
        .map(key => [key, r[key] - baseline[key]]));
      return {...r, minusZ0};
    })));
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
