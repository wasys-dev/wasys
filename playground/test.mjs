// SPDX-License-Identifier: MIT
import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { serve } from './server.mjs';

const server = process.env.PLAYGROUND_URL ? null : serve();
if (server) await once(server, 'listening');
const url = process.env.PLAYGROUND_URL || 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [],
    shutdowns = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
    if (msg.text().startsWith('Linux shutdown ')) shutdowns.push(JSON.parse(msg.text().slice(15)));
  });
  page.on('response', (r) => {
    if (r.status() >= 400) errors.push(r.status() + ' ' + r.url());
  });
  // Observe the actual serial stream sent by the Linux worker, before xterm rendering.
  const serial = () => page.evaluate(() => window.serial);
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
  try {
    await page.goto(url);
    for (let round = 1; round <= 2; round++) {
      await page.waitForSelector('[data-mode=running],[data-mode=error]', { timeout: 130000 });
      assert.equal(
        await page.locator('#status').textContent(),
        'Running',
        await page.locator('#splash').innerText(),
      );
      assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);
      const run = async (label, pattern) => {
        const offset = (await serial()).length;
        await page.getByRole('button', { name: new RegExp('^' + label) }).click();
        await page.waitForFunction(
          (n) => window.serial.length > n && !document.querySelector('#power').disabled,
          offset,
        );
        assert.match((await serial()).slice(offset), pattern);
      };
      await run('Machine architecture', /^x86_64$/m);
      await run('Alpine version', /^3\.21\.3$/m);
      await run('Running processes', /\/bin\/sh -i/);
      await run('Memory usage', /^Mem:\s+\d+/m);
      await run('Shell pipeline', /^\s*3$/m);
      await run('Child exit status', /^42$/m);
      await page.locator('#tty').click();
      await page.keyboard.type('test ! -e /tmp/run && touch /tmp/run && /bin/true && echo ELF=$?');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => /^ELF=0$/m.test(window.serial));
      await page.locator('#power').click();
      await page.waitForSelector('[data-mode=off]', { timeout: 60000 });
      assert.match(await serial(), /reboot: Power down/);
      const result = shutdowns[round - 1];
      assert.ok(
        result.installed > 0 &&
          result.installed === result.released &&
          result.installed === result.observed,
      );
      assert.ok(result.code === 0 && result.compilerClosed && !result.active);
      assert.deepEqual(errors, []);
      console.log({
        round,
        engine: browser.version(),
        url,
        ...result,
        stages: 'x86_64 Alpine 3.21.3 PIPE=3 WAIT=42 ELF=0 Power down',
      });
      if (round === 1) {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate(() => {
          window.serial = '';
        });
        await page.locator('#restart').click();
      }
    }
  } catch (err) {
    console.error(errors.slice(-8), (await serial())?.slice(-500));
    throw err;
  }
} finally {
  await browser.close();
  server?.close();
}
