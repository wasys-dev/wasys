// SPDX-License-Identifier: MIT
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { serve } from '../server.mjs';
import { inspectFrame } from './assert-frame.mjs';
const app = process.argv[2];
assert.ok(['x11', 'blender', 'oci', 'gimp'].includes(app));
const gimpReuse = process.env.GIMP_REUSE ?? '0';
const gimpMemo = process.env.GIMP_MEMO ?? (process.env.GIMP_REUSE === undefined ? '0' : '2');
assert.ok(['0', '1', '2'].includes(gimpMemo), 'GIMP_MEMO must be 0, 1, or 2');
assert.ok(['0', '1', '2'].includes(gimpReuse), 'GIMP_REUSE must be 0, 1, or 2');
if (process.env.GIMP_REUSE !== undefined)
  assert.equal(gimpMemo, '2', 'Reuse comparisons require GIMP_MEMO=2');
const server = serve();
await once(server, 'listening');
const browser = await chromium.launch({ channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
const errors = [],
  shutdowns = [];
page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(msg.text());
  if (msg.text().startsWith('Lab shutdown ')) shutdowns.push(JSON.parse(msg.text().slice(13)));
});
page.on('pageerror', (e) => errors.push(e.message));
try {
  await page.goto('http://127.0.0.1:' + server.address().port + '/desktop/' +
    (app === 'gimp' ? '?gimpMemo=' + gimpMemo + '&gimpReuse=' + gimpReuse : ''));
  await page.locator('#' + app).click();
  await page.locator('#file').setInputFiles('dist/lab/apps.ext4');
  const runStarted = Date.now();
  await page.locator('#run').click();
  if (app === 'x11') {
    await page.waitForSelector('[data-mode=running],[data-mode=error]', { timeout: 270000 });
    assert.equal(await page.locator('#status').textContent(), 'Live');
    const canvas = page.locator('canvas');
    const box = await canvas.boundingBox();
    const scale = Math.min(box.width / 640, box.height / 400);
    const point = (x, y) => [
      box.x + box.width / 2 + (x - 320) * scale,
      box.y + box.height / 2 + (y - 200) * scale,
    ];
    const state = async () =>
      page.evaluate(
        '(' +
          inspectFrame.toString() +
          ')(document.querySelector("canvas").getContext("2d").getImageData(0,0,640,400).data)',
      );
    async function until(check) {
      const deadline = Date.now() + 180000;
      let result;
      do {
        result = await state();
        if (result.ready && check(result)) return result;
        await page.waitForTimeout(350);
      } while (Date.now() < deadline);
      throw Error('No matching frame ' + JSON.stringify(result));
    }
    await until(() => true);
    await page.mouse.move(...point(25, 175));
    const left = await until((s) => s.x < 391);
    await page.mouse.move(...point(618, 175));
    const right = await until((s) => s.x > 419);
    await page.mouse.click(...point(107, 278), { delay: 200 });
    await until((s) => s.digit !== left.digit);
    console.log({ left: left.x, right: right.x, calculatorUpdated: true });
    await page.screenshot({ path: 'app.png' });
    await page.locator('#stop').click();
  }
  await page.waitForSelector('[data-mode=off],[data-mode=error]', {
    timeout: app === 'x11' ? 90000 : app === 'gimp' ? 2100000 : 660000,
  });
  assert.equal(await page.locator('#status').textContent(), 'Closed');
  const output = await page.locator('#output').textContent();
  if (app === 'gimp') {
    assert.match(output, /^GIMP_VERSION=GNU Image Manipulation Program version 2\.10\.\d+.*$/m);
    assert.match(output, /^GIMP_IMAGE=64x48 RGB=19,117,209 DELETED$/m);
    assert.match(output, /^GIMP_XCF=[1-9]\d*x[1-9]\d* RGB=19,117,209 CONTROL_OK REOPENED$/m);
    const dimensions = output.match(/^GIMP_PNG=([1-9]\d*)x([1-9]\d*) LIBPNG_VERIFIED$/m);
    assert.ok(dimensions, 'Missing independently verified PNG');
    const download = page.waitForEvent('download');
    await page.locator('#edited').click();
    const file = await download;
    assert.equal(file.suggestedFilename(), 'gimp-edited.png');
    await file.saveAs('gimp-edited.png');
    const png = readFileSync('gimp-edited.png');
    assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    assert.equal(png.toString('ascii', 12, 16), 'IHDR');
    assert.equal(png.readUInt32BE(16), Number(dimensions[1]));
    assert.equal(png.readUInt32BE(20), Number(dimensions[2]));
    const checksum = output.match(/^GIMP_PNG_SHA256=([a-f0-9]{64})$/m);
    assert.ok(checksum, 'Missing guest PNG checksum');
    assert.equal(createHash('sha256').update(png).digest('hex'), checksum[1]);
    console.log('GIMP_PNG_DOWNLOAD_OK', dimensions[1], dimensions[2], png.length, checksum[1]);
    assert.match(output, /batch command executed successfully/);
    assert.match(output, /^STATUS=0$/m);
    console.log(
      'GIMP_PIXEL_OK',
      await page.locator('#time').innerText(),
      await page.locator('#phase').innerText(),
    );
    await page.screenshot({ path: 'app.png', fullPage: true });
  }
  if (app === 'blender') {
    assert.match(output, /BLENDER_SCENE 4\.3\.0 .+Camera.+Cube.+Light/);
    await page.screenshot({ path: 'app.png' });
  }
  if (app === 'oci') {
    assert.match(output, /^CPython 3\.12\.\d+ x86_64$/m);
    assert.match(output, /^SQLite answer 42$/m);
    await page.screenshot({ path: 'app.png' });
  }
  assert.match(output, /reboot: Power down/);
  assert.equal(shutdowns.length, 1);
  const s = shutdowns[0];
  assert.ok(
    s.code === 0 && s.active === 0 && s.compilerClosed && s.installed > 0 && s.installed === s.released,
  );
  assert.deepEqual(errors, []);
  if (app === 'gimp') {
    const g = s.gimp;
    assert.ok(g, 'Missing GIMP cache accounting');
    assert.equal(g.memoMode, Number(gimpMemo));
    assert.equal(g.memoEnabled, gimpMemo !== '0');
    assert.equal(g.reuseMode, Number(gimpReuse));
    const { modules, instances } = g.reuse;
    if (gimpReuse === '0') {
      assert.ok(!modules || (!modules.lookups && !modules.hits && !modules.constructs));
      assert.ok(!instances || (!instances.hits && !instances.misses));
    } else {
      assert.ok(modules?.enabled && modules.lookups > 0 && modules.hits > 0 && modules.clears > 0,
        'Module reuse did not hit or clear');
    }
    if (gimpReuse === '2') {
      assert.ok(instances?.enabled && instances.hits > 0 && instances.clears > 0,
        'Instance reuse did not hit or clear');
      assert.equal(instances.micFailures, 0);
      assert.ok(instances.micResetHits > 0 && instances.micResetHits <= instances.hits,
        'MIC reset reuse did not hit');
    } else {
      assert.ok(!instances || (!instances.hits && !instances.misses));
    }
    if (modules) {
      assert.equal(modules.entries, 0);
      assert.equal(modules.bytes, 0);
    }
    if (instances) assert.equal(instances.entries, 0);
    assert.ok(g.compilerCalls > 0 && g.compileRequests > 0 && g.emitted > 0);
    assert.equal(g.compileRequests, g.compilerCalls + g.hits);
    assert.equal(g.bytesAfterClear, 0);
    assert.equal(g.entriesAfterClear, 0);
    if (gimpMemo !== '0') {
      assert.ok(g.hits > 0 && g.bytesBeforeClear > 0 && g.entriesBeforeClear > 0);
      assert.ok(g.adaptiveLevel >= 0 && g.adaptiveLevel <= (gimpMemo === '2' ? 4 : 0));
      assert.equal(g.maxPayloadBytes, (32 + 8 * g.adaptiveLevel) * 1024 * 1024);
      assert.ok(g.bytesBeforeClear <= g.maxPayloadBytes);
      assert.ok(g.jitMissAfterEviction <= g.capacityEvictions);
    } else {
      assert.equal(g.hits, 0);
      assert.equal(g.hints, 0);
      assert.equal(g.bytesBeforeClear, 0);
      assert.equal(g.entriesBeforeClear, 0);
      assert.equal(g.maxPayloadBytes, 0);
      assert.equal(g.jitMissAfterEviction, 0);
      assert.equal(g.capacityEvictions, 0);
    }
    for (const stage of ['connected', 'shellReady', 'xServer', 'image', 'xcf', 'png', 'transferEnd',
      'version', 'status', 'powerDown', 'closed']) {
      assert.ok(Number.isFinite(g.stages[stage]), 'Missing GIMP stage: ' + stage);
      const s = g.stageStats[stage];
      assert.ok(s && Number.isFinite(s.compilerCalls) && Number.isFinite(s.emitted) &&
        Number.isFinite(s.jitMissAfterEviction) && Number.isFinite(s.capacityEvictions) &&
        Number.isFinite(s.bytes) && Number.isFinite(s.maxPayloadBytes), 'Missing stage stats: ' + stage);
      assert.ok(s.bytes <= s.maxPayloadBytes);
    }
    assert.equal(g.stageStats.closed.compilerCalls, g.compilerCalls);
    assert.equal(g.stageStats.closed.emitted, g.emitted);
    assert.equal(g.stageStats.closed.jitMissAfterEviction, g.jitMissAfterEviction);
    assert.equal(g.stageStats.closed.capacityEvictions, g.capacityEvictions);
    assert.equal(g.stageStats.closed.bytes, g.bytesBeforeClear);
    assert.equal(g.stageStats.closed.maxPayloadBytes, g.maxPayloadBytes);
    const phaseCounts = {};
    let previous = g.stageStats.boot;
    for (const stage of Object.keys(g.stages)) {
      if (stage === 'boot') continue;
      const current = g.stageStats[stage];
      const delta = (field) => {
        const value = current[field] - previous[field];
        assert.ok(value >= 0, 'GIMP counter decreased: ' + stage + '.' + field);
        return value;
      };
      phaseCounts[stage] = {
        compilerCalls: delta('compilerCalls'), emitted: delta('emitted'),
        jitMissAfterEviction: delta('jitMissAfterEviction'), capacityEvictions: delta('capacityEvictions'),
        bytes: current.bytes, maxPayloadBytes: current.maxPayloadBytes,
        misses: Object.fromEntries(Object.keys(current.misses).map((key) => {
          const value = current.misses[key] - previous.misses[key];
          assert.ok(value >= 0, 'GIMP miss counter decreased: ' + stage + '.' + key);
          return [key, value];
        })),
      };
      previous = current;
    }
    const phaseMs = {
      startup: g.stages.shellReady,
      xStartup: g.stages.xServer - g.stages.shellReady,
      image: g.stages.image - g.stages.xServer,
      roundTrip: g.stages.png - g.stages.image,
      transfer: g.stages.transferEnd - g.stages.png,
      shutdown: g.stages.closed - g.stages.transferEnd,
    };
    console.log('GIMP_CACHE_AB', JSON.stringify({ ...g, phaseMs, phaseCounts,
      browserWallMs: Date.now() - runStarted }));
  }
  console.log(browser.version(), app, s, output.slice(-360));
} catch (e) {
  console.log(errors.slice(-4), (await page.locator('body').textContent()).slice(0, 410));
  console.log((await page.locator('#output').textContent()).slice(-850));
  await page.screenshot({ path: 'app.png' });
  throw e;
} finally {
  await browser.close();
  server.close();
}
