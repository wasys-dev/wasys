// SPDX-License-Identifier: MIT
// Run the same standalone Node eval in fresh guests across the memo A/B and jitless diagnostic.
import { strict as assert } from 'node:assert';
import {writeFile} from 'node:fs/promises';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { chromium } from 'playwright-core';
import registry from './paired-registry.mjs';
import { serve } from '../server.mjs';

const counts = [100, 10000, 100000];
// The explicit writes mark entry into each loop before it can stall. The
// elapsed time is measured inside Node, separately from the browser clock.
const source = `const write = s => new Promise((resolve, reject) => process.stdout.write("\\n" + s + "\\n", e => e ? reject(e) : resolve()));
void (async () => {
  const fs = await import("node:fs");
  const emitWritableExecutableMaps = async () => {
    await write("WASYS_NODE_MAP_PID " + process.pid);
    for (const line of fs.readFileSync("/proc/self/maps", "utf8").split("\\n")) {
      const fields = line.trim().split(/\\s+/);
      if (fields.length > 1 && fields[1].includes("w") && fields[1].includes("x"))
        await write("WASYS_NODE_MAP " + line);
    }
  };
  await write("WASYS_NODE_STEP_READY " + process.version);
  for (const n of [100, 10000, 100000]) {
    if (n === 10000) await emitWritableExecutableMaps();
    await write("WASYS_NODE_STEP_BEGIN " + n);
    const t = process.hrtime.bigint();
    let sum = 0;
    for (let i = 0; i < n; i++) sum += i * i;
    const ns = (process.hrtime.bigint() - t).toString();
    if (sum !== (n - 1) * n * (2 * n - 1) / 6) throw Error("wrong sum " + sum);
    await write("WASYS_NODE_STEP_END " + n + " " + sum + " " + ns);
  }
  await write("WASYS_NODE_STEP_DONE 3");
})().catch(e => { console.error(e); process.exitCode = 1; });`;
// Keep the terminal command on a single line; the guest receives the exact
// same source in each arm. Shell quoting preserves the JS double quotes.
const evalSource = source.replaceAll('\n', ' ');
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const summarizeProfile = profile => {
  if (!profile) return null;
  const sum = profile.sum100000 ?? {};
  const hot = sum.hotPageEvidence ?? {};
  return {
    singleStepExactBytesEnabled: profile.singleStepExactBytesEnabled,
    boundedModuleReuseEnabled: profile.boundedModuleReuseEnabled,
    instanceReuseEnabled: profile.instanceReuseEnabled,
    diagnosticErrors: profile.diagnosticErrors ?? [],
    points: {
      sum100000Start: Boolean(profile.points?.sum100000Start),
      sum100000End: Boolean(profile.points?.sum100000End),
    },
    windowDelta: profile.windowDelta,
    npm: profile.npm ?? null,
    sum100000: {
      compileCalls: sum.compileCalls,
      linkedMemoRequests: sum.linkedMemoRequests,
      emitted: sum.emitted,
      translationCallbackTimeMs: sum.translationCallbackTimeMs,
      hotPageEvidence: {
        hotPage: hot.hotPage,
        discoveryCandidatePage: hot.discoveryCandidatePage,
        sampledCallbackCount: hot.sampledCallbackCount,
        hottestSampledPageCount: hot.hottestSampledPageCount,
        procMapsEntry: hot.procMapsEntry,
        sampledSingleStepCallbacks: hot.sampledSingleStepCallbacks,
        samples: hot.samples?.slice(0, 8) ?? [],
      },
    },
  };
};

const server = serve(0, async (req, res) => {
  const response = await registry.fetch(
    new Request('http://127.0.0.1:' + server.address().port + req.url, { headers: req.headers }),
    {}, { waitUntil() {} },
  );
  res.writeHead(response.status, Object.fromEntries(response.headers));
  Readable.fromWeb(response.body).on('error', err => res.destroy(err)).pipe(res);
});
await once(server, 'listening');
const browser = await chromium.launch({ channel: 'chrome' });
const context = await browser.newContext({ viewport: { width: 1440, height: 950 } });

async function run({jitless = false, singleStepExactBytes = false,
  boundedModuleReuse = false, instanceReuse = false, runNpm = false} = {}) {
  const mode = jitless ? 'jitless' : instanceReuse ? 'normal-exact-plus-module-and-instance-lru'
    : boundedModuleReuse ? 'normal-exact-plus-module-lru'
    : singleStepExactBytes ? 'normal-exact-single-step' : 'normal-default';
  const page = await context.newPage();
  const row = { mode, steps: [], correct: false };
  let shutdown;
  page.on('console', msg => {
    if (msg.text().startsWith('Image shutdown ')) shutdown = JSON.parse(msg.text().slice(15));
    if (msg.type() === 'error') console.error('NODE_STEP_BROWSER', mode, msg.text().slice(0, 200));
  });
  page.on('pageerror', err => console.error('NODE_STEP_PAGE', mode, err.message));
  await page.addInitScript(({enableSingleStepExactBytes, enableBoundedModuleReuse, enableInstanceReuse}) => {
    window.serial = '';
    window.events = [];
    window.nodeReadyProfiles = [];
    const Native = Worker;
    window.Worker = class extends Native {
      constructor(script, ...args) {
        const url = new URL(script, location.href);
        url.searchParams.set('nodeReadyProfile', '1');
        if (enableSingleStepExactBytes) url.searchParams.set('singleStepExactBytes', '1');
        if (enableBoundedModuleReuse) url.searchParams.set('boundedModuleReuse', '1');
        if (enableInstanceReuse) url.searchParams.set('instanceReuse', '1');
        super(url, ...args);
        this.addEventListener('message', ({ data }) => {
          if (data.type === 'trace') window.trace = data;
          if (data.type === 'output') {
            window.serial += data.value.replaceAll('\r', '');
            window.events.push([window.serial.length, performance.now()]);
          } else if (data.type === 'nodeReadyProfile') {
            window.nodeReadyProfiles.push(data.value);
          }
        });
      }
    };
  }, {enableSingleStepExactBytes:singleStepExactBytes,
    enableBoundedModuleReuse:boundedModuleReuse, enableInstanceReuse:instanceReuse});
  async function marker(pattern, offset, timeout) {
    await page.waitForFunction(
      ({ pattern, offset }) => new RegExp(pattern, 'm').test(window.serial.slice(offset)) ||
        !!document.querySelector('#stage[data-mode=error]'),
      { pattern, offset }, { timeout, polling: 100 },
    );
    const hit = await page.evaluate(({ pattern, offset }) => {
      const m = window.serial.slice(offset).match(new RegExp(pattern, 'm'));
      if (!m) return null;
      const end = offset + m.index + m[0].length;
      const event = window.events.find(([length]) => length >= end);
      return { end, ms: event[1], match: m[0] };
    }, { pattern, offset });
    if (!hit) throw Error(await page.locator('#stage').innerText());
    return hit;
  }
  async function send(command) {
    await page.locator('.xterm-helper-textarea').focus();
    await page.keyboard.insertText(command);
    const start = await page.evaluate(() => ({ offset: window.serial.length, ms: performance.now() }));
    await page.keyboard.press('Enter');
    return start;
  }
  try {
    await page.goto('http://127.0.0.1:' + server.address().port + '/run/');
    await page.fill('#name', 'node:26-alpine');
    await page.locator('details').first().evaluate(el => { el.open = true; });
    await page.fill('#args', '["/bin/sh","-l"]');
    await page.click('#run');
    const shell = await marker('# ', 0, 150000);
    console.log('NODE_STEP_SHELL', mode, Math.round(shell.ms));
    const wait = (pattern, offset) => marker(pattern,offset,420000);
    if (runNpm) {
      const peakPrelude = "const fs=require('node:fs');let done=false;function report(){if(done)return;done=true;const m=fs.readFileSync('/proc/self/status','utf8').match(/^VmHWM:\\s+(\\d+)/m);if(m)console.log('WASYS_NPM_PEAK_RSS_KB '+m[1])}process.on('exit',report);process.on('SIGTERM',()=>{report();console.log('WASYS_NPM_TERM');process.exit(143)})";
      const npmProgram = jitless
        ? 'timeout 300 node --jitless "$(readlink -f "$(command -v npm)")" -v'
        : 'timeout 38 npm -v';
      const npmStart = await send('printf "\\nWASYS_NPM_""BEGIN\\n"; ' +
        'printf \'%s\\n\' ' + quote(peakPrelude) + ' > /tmp/wasys-npm-peak.cjs; ' +
        'export NODE_OPTIONS=--require=/tmp/wasys-npm-peak.cjs; ' + npmProgram + '; npm_rc=$?; ' +
        'printf "\\nWASYS_NPM_""RC %s\\n" "$npm_rc"; rm -f /tmp/wasys-npm-peak.cjs');
      const npmHit = await wait('^WASYS_NPM_RC ([0-9]+)$', npmStart.offset);
      const npmText = stripVTControlCharacters(await page.evaluate(
        offset => window.serial.slice(offset), npmStart.offset)).replaceAll('\r', '');
      const npmRc = Number(npmHit.match.split(' ')[1]);
      const npmVersion = npmText.split('\n').map(line => line.trim())
        .find(line => /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(line)) ?? null;
      const peakValues = [...npmText.matchAll(/^WASYS_NPM_PEAK_RSS_KB (\d+)$/gm)]
        .map(match => Number(match[1]));
      const peakRssKiB = peakValues.length ? Math.max(...peakValues) : null;
      // Alpine's BusyBox timeout reports 143; the Node preload records SIGTERM
      // before exiting. GNU timeout reports 124. Require explicit timeout evidence.
      const timedOut = npmRc === 124 ||
        (npmRc === 143 && (/(?:^|\n)Terminated(?:\n|$)/.test(npmText) ||
          /(?:^|\n)WASYS_NPM_TERM(?:\n|$)/.test(npmText)));
      row.npm = {rc:npmRc, version:npmVersion, wallMs:Number((npmHit.ms - npmStart.ms).toFixed(3)),
        timedOut, peakRssKiB, output:npmText.slice(-500)};
      console.log('NODE_STEP_NPM', mode, JSON.stringify(row.npm));
    }
    await send('uname -m; exit');
    await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 90000 });
    const serial = stripVTControlCharacters(await page.evaluate(() => window.serial));
    assert.ok(serial.includes('x86_64'));
    assert.match(serial, /reboot: Power down/);
    assert.equal(await page.locator('#stage').innerText(), 'Exited 0');
    row.shutdown = shutdown && {
      installed: shutdown.installed,
      released: shutdown.released,
      active: shutdown.active,
      compilerClosed: shutdown.compilerClosed,
      boundedModuleReuse: shutdown.boundedModuleReuse ?? null,
      instanceReuse: shutdown.instanceReuse ?? null,
    };
    assert.ok(shutdown?.compilerClosed && !shutdown.active && shutdown.installed > 0 &&
      shutdown.installed === shutdown.released);
    if (boundedModuleReuse) {
      assert.equal(shutdown.boundedModuleReuse?.entries, 0, 'module cache was not cleared on shutdown');
      assert.equal(shutdown.boundedModuleReuse?.bytes, 0, 'module byte snapshots were not cleared on shutdown');
      assert.equal(shutdown.boundedModuleReuse?.maxEntries, 2048);
      assert.equal(shutdown.boundedModuleReuse?.maxBytes, 8 * 1024 * 1024);
      assert.ok(shutdown.boundedModuleReuse.peakEntries <= shutdown.boundedModuleReuse.maxEntries);
    }
    assert.ok(row.npm.rc === 0 || row.npm.timedOut);
    for (const name of ['memo','module']) {
      const data = await page.evaluate(name => new Uint8Array(window.trace[name].buffer).toBase64(), name);
      const bytes = Buffer.from(data,'base64');
      assert.ok(bytes.length > 10000 && bytes.length % 8 === 0);
      await writeFile(process.env.RUNNER_TEMP+'/'+name+'.trace',bytes);
      console.log('CACHE_TRACE', name, bytes.length/8);
    }
    console.log('NODE_STEP_SHUTDOWN', mode, JSON.stringify(row.shutdown));
    row.correct = true;
  } catch (err) {
    row.error = err.message.slice(0, 300);
    row.tail = await page.evaluate(() => window.serial.slice(-900)).catch(() => '');
    console.error('NODE_STEP_FAILED', mode, row.error, JSON.stringify(row.tail));
  } finally {
    console.log('NODE_STEP_RESULT', JSON.stringify(row));
    await page.close();
  }
  return row;
}

try {
  console.log('NODE_STEP_BROWSER_VERSION', browser.version());
  const results = [];
  const variant = process.env.LOOKUP_ARM;
  const arms = variant ? [{runNpm:true, singleStepExactBytes:true, boundedModuleReuse:true, instanceReuse:variant === 'candidate'}] : [
    {singleStepExactBytes:false, runNpm:true},
    {singleStepExactBytes:true, boundedModuleReuse:true, instanceReuse:true, runNpm:true},
    {jitless:true, runNpm:true},
  ];
  for (const options of arms) results.push(await run(options));
  assert.ok(results.every(r => r.correct), 'one or more node arms failed');
} finally {
  await context.close();
  await browser.close();
  server.close();
}
