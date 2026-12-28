// SPDX-License-Identifier: MIT
import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { serve } from '../server.mjs';

const server = process.env.PLAYGROUND_URL ? null : serve();
if (server) await once(server, 'listening');
const url = process.env.PLAYGROUND_URL?.replace(/\/$/, '') || 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
const errors = [],
  results = [],
  requests = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(msg.text());
  if (msg.text().startsWith('Image shutdown ')) results.push(JSON.parse(msg.text().slice(15)));
});
page.on('request', (r) => {
  if (r.url().includes('/blobs/')) requests.push(r.url());
});
await page.addInitScript(() => {
  window.serial = '';
  const Native = window.Worker;
  window.Worker = class extends Native {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', ({ data }) => {
        if (data.type === 'output') window.serial += data.value.replaceAll('\r', '');
      });
    }
  };
});
if (server)
  await page.route('**/api/oci/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const res = await page.request.get('https://playground.wasys.dev' + path, {
      headers: { 'X-Wasys-Image': '1' },
      timeout: 90000,
    });
    await route.fulfill({ response: res });
  });
const stage = page.locator('#stage');
try {
  console.log(browser.version(), url);
  await page.goto(url + '/run/');
  for (const [name, expected] of [
    ['hello-world', /Hello from Docker!/],
    ['alpine:3.21', /^x86_64$/m],
    ['alpine:3.21', /^x86_64$/m],
    ['python:3.12-alpine', /^WASYS_PY 42$/m],
  ]) {
    requests.length = 0;
    await page.evaluate(() => {
      window.serial = '';
    });
    await page.fill('#name', name);
    await page
      .locator('details')
      .first()
      .evaluate((el) => (el.open = true));
    await page.fill('#args', name.startsWith('python') ? '["python","-c","print(\\"WASYS_PY\\", 6*7)"]' : '');
    await page.click('#run');
    if (name.startsWith('alpine')) {
      await page.waitForFunction(
        () => /\/ # /.test(window.serial) || document.querySelector('#stage').dataset.mode === 'error',
        null,
        { timeout: 100000 },
      );
      if ((await stage.getAttribute('data-mode')) === 'running') {
        await page.locator('#tty').click();
        await page.keyboard.type('uname -m; exit');
        await page.keyboard.press('Enter');
      }
    }
    await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 210000 });
    const serial = await page.evaluate(() => window.serial);
    console.log(name, await stage.innerText(), serial.slice(-600), results.at(-1), requests.length);
    assert.equal(await stage.innerText(), 'Exited 0');
    assert.match(serial, expected);
    assert.match(serial, /reboot: Power down/);
    assert.doesNotMatch(serial, /job control turned off/);
    assert.match(await page.locator('#boot-log').textContent(), /erofs .*mounted/);
    const result = results.at(-1);
    assert.ok(
      result.installed > 0 &&
        result.installed === result.released &&
        result.compilerClosed &&
        !result.active &&
        result.reads,
    );
    if (results.length === 3) {
      assert.equal(result.cache, 'Hit');
      assert.equal(result.received, 0);
      assert.equal(result.id, results[1].id);
      assert.ok(requests.length <= 1);
      assert.ok(result.read < result.size);
    } else assert.ok(result.received > 0);
    if (results.length === 2) await page.screenshot({ path: 'alpine-run.png', fullPage: true });
  }
  assert.equal(results.length, 4);
  await page.click('#clear');
  await page.getByText('Image cache cleared').waitFor();
  assert.deepEqual(errors, []);
} finally {
  console.log(
    'Final status',
    await stage.innerText(),
    await page.evaluate(() => window.serial.slice(-500)),
    errors.slice(0, 4),
  );
  await page.screenshot({ path: 'run.png', fullPage: true });
  await browser.close();
  server?.close();
}
