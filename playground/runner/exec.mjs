// SPDX-License-Identifier: MIT
import { chromium } from 'playwright-core';
import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { stripVTControlCharacters } from 'node:util';
import registry from '../registry.mjs';

const app = process.argv[2];
const images = {
  node: 'node:26-alpine',
  alpine: 'alpine:3.24',
  debian: 'debian:13-slim',
  python: 'python:3.15-alpine',
  postgres: 'postgres:17-alpine',
  redis: 'redis:8.0-alpine',
};
assert.ok(Object.hasOwn(images, app));
const hosted = process.env.PLAYGROUND_URL;
// Serve the actual registry worker, with an empty edge cache for local CI.
const server = hosted
  ? null
  : (await import('../server.mjs')).serve(0, async (req, res) => {
      const response = await registry.fetch(
        new Request('http://127.0.0.1:' + server.address().port + req.url, { headers: req.headers }),
        {},
        { waitUntil() {} },
      );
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
    if (m.type() === 'error') console.error('Browser', m.text().slice(0, 210));
    if (m.text().startsWith('Image shutdown ')) result.push(JSON.parse(m.text().slice(15)));
  });
  page.on('requestfailed', (r) =>
    console.log('Request failed', new URL(r.url()).pathname.slice(0, 100), r.failure()?.errorText),
  );
  page.on('pageerror', (e) => console.error('PAGE', e.message));
  if (!hosted) {
    const worker = await readFile('dist/run/worker.mjs', 'utf8');
    assert.ok(worker.includes('imports.wafex = memo.imports;'));
    await page.route('**/run/worker.mjs', async (route) =>
      route.fulfill({
        response: await route.fetch(),
        body:
          mode === 'base' ? worker.replace('imports.wafex = memo.imports;', 'imports.wafex = raw;') : worker,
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
    async function send(cmd) {
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.insertText(cmd);
      const t = await page.evaluate(() => performance.now());
      await page.keyboard.press('Enter');
      return t;
    }
    const times = [];
    if (app === 'redis') {
      const t = await send('redis-server --daemonize yes && echo STARTED\'\'OK');
      await marker('STARTEDOK');
      // A successful daemon fork precedes the server listening on loopback.
      await send('for n in 1 2 3 4 5; do redis-cli ping && break; sleep 1; done');
      times.push(Math.round((await marker('\nPONG\n')) - t));
      await send('redis-server --version && redis-cli shutdown nosave && echo STOPPED\'\'OK');
      await marker('STOPPEDOK');
    }
    if (app === 'node') {
      for (let i = 0; i < 2; ++i) {
        const offset = await page.evaluate(() => window.serial.length);
        const t = await send("node -e 'console.log(6*7)'; echo RC=$? END''_" + i + "_DONE");
        times.push(Math.round((await marker('END_' + i + '_DONE', 180000)) - t));
        const text = await page.evaluate(start => window.serial.slice(start), offset);
        const lines = stripVTControlCharacters(text).split('\n');
        assert.ok(lines.includes('RC=0 END_' + i + '_DONE') && lines.includes('42'), text.slice(-350));
      }
      console.log('NODE_EVAL_OK', times);
    }
    const repetitions = { postgres: 1, redis: 0, node: 0 }[app] ?? 3;
    for (let i = 0; i < repetitions; i++) {
      const task =
        app === 'postgres'
          ? 'postgres --version'
          : app === 'python'
            ? "python3 -c 'print(sum(i*i for i in range(100000)))'"
            : 'for j in 1 2 3 4 5 6 7 8 9 10; do /bin/true || { j=0; break; }; done; test "$j" = 10';
      const t = await send(task + " && echo GOOD''" + i + " || echo FAIL''" + i);
      times.push(Math.round((await marker('GOOD' + i)) - t));
    }
    await send('uname -m; exit');
    await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 90000 });
    const serial = await page.evaluate(() => window.serial);
    assert.match(serial, /\nx86_64\n/);
    assert.match(serial, /reboot: Power down/);
    if (app === 'postgres') assert.match(serial, /PostgreSQL\) 17\.\d+/);
    if (app === 'redis') {
      assert.match(serial, /Redis server v=8\.0\.\d+/);
      console.log('REDIS_OK', serial.match(/Redis server v=8\.0\.\d+/)[0], 'PONG', 'shutdown nosave');
    }
    if (app === 'python') assert.equal(serial.match(/333328333350000/g)?.length, 3);
    assert.equal(await page.locator('#stage').innerText(), 'Exited 0');
    assert.equal(result.length, 1);
    const r = result[0];
    assert.ok(r.compilerClosed && !r.active && r.installed > 0 && r.installed === r.released);
    if (digest) {
      assert.equal(r.id, digest);
      assert.equal(r.received, 0);
    } else digest = r.id;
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
  if (hosted) {
    const r = await run('hosted');
    assert.ok(r.reuse.emitted > 0 && r.reuse.hits > 0);
  } else {
    const a = await run('base'),
      b = await run('memo');
    if (app !== 'postgres' && app !== 'redis' && app !== 'node') {
      const c = await run('memo'),
        d = await run('base');
      assert.ok(b.reuse.hits > 0 && c.reuse.hits > 0);
      assert.ok(b.reuse.emitted + c.reuse.emitted < a.reuse.emitted + d.reuse.emitted);
    }
  }
} finally {
  await chrome.close();
  server?.close();
}
