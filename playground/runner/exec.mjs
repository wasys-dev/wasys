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
  ruby: 'ruby:4.0-alpine',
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
    const times = [], outcomes = [];
    const count = app === 'ruby' ? 12 : 2;
    const cmd = app === 'ruby'
      ? "ruby -e 'p (0...100000).sum{|i|i*i}'"
      : "node -e 'console.log(6*7)'";
    for (let i = 0; i < count; i++) {
      const off = await page.evaluate(() => window.serial.length);
      const t = await send(cmd + "; echo RC=$? EN''D_" + i + "_DONE");
      const elapsed = Math.round((await marker('END_' + i + '_DONE', 180000)) - t);
      const text = await page.evaluate(n => window.serial.slice(n), off);
      // Node prints numbers with ANSI colors on a PTY. Match complete output
      // lines and the per-invocation exit marker after removing formatting.
      const lines = stripVTControlCharacters(text).split('\n');
      const good = lines.includes('RC=0 END_' + i + '_DONE') &&
        lines.includes(app === 'ruby' ? '333328333350000' : '42');
      console.log('CASE', app, i, good, elapsed, good ? '' : text.slice(0,330));
      times.push(elapsed);
      outcomes.push(good);
    }
    await send('uname -m; exit');
    await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 90000 });
    const serial = await page.evaluate(() => window.serial);
    assert.match(serial, /\nx86_64\n/);
    assert.match(serial, /reboot: Power down/);
    assert.equal(await page.locator('#stage').innerText(), 'Exited 0');
    assert.equal(result.length, 1);
    const r = result[0];
    assert.ok(r.compilerClosed && !r.active && r.installed > 0 && r.installed === r.released);
    if (digest) {
      assert.equal(r.id, digest);
      assert.equal(r.received, 0);
    } else digest = r.id;
    console.log('EXEC_RESULT', JSON.stringify({ app, mode, shellMs, times, ...r }), serial.slice(-185));
    assert.ok(outcomes.every(Boolean), JSON.stringify(outcomes));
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
  await run(process.env.VARIANT === 'raw' ? 'base' : 'memo');
} finally {
  await chrome.close();
  server?.close();
}
