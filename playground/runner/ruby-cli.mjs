// SPDX-License-Identifier: MIT
// Exercise ordinary Ruby startup, arithmetic, method lookup and string hashing.
import { chromium } from 'playwright-core';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { strict as assert } from 'node:assert';

const exec = promisify(execFile);
const compiler = '2054b6b1c4b112bdf3b2b7575f4ef732d5fbda28e0420eac71fc9b4333ff6ea6';
const image = 'ruby@sha256:116b27bdc5453ebb6f185d635b64cda3ab95415035b9467f8f21622762fbfe2f';
const program = 'a=37; b=5; raise "arithmetic" unless [a+b,a%b,a&b,3.5%2.0]==[42,2,5,1.5]; ' +
  '[[Integer,:+],[Integer,:%],[Integer,:&],[Float,:%]].each { |k,m| raise "method" unless k.instance_method(m).owner==k }; ' +
  'puts "RUBY_CLI_OK #{"wasys".hash}"';
const modes = ['default', '1', '2', 'default', '1', '2'];
const out = 'ruby-cli-results';
await mkdir(out, { recursive: true });
const report = { compiler, image, boots: [], native: [], errors: [] };
const assetChecks = [];
function fail(s) { report.errors.push(s); console.error('FAIL', s); }
function hashValue(text) {
  const matches = Array.from(text.matchAll(/^RUBY_CLI_OK (-?\d+)\n/gm));
  return matches.length === 1 ? matches[0][1] : null;
}
function seedEvidence(rows) {
  const a = rows.filter(r => r.mode === '1' && r.hash !== null).map(r => r.hash);
  const b = rows.filter(r => r.mode === '2' && r.hash !== null).map(r => r.hash);
  if (a.length < 2 || b.length < 2) return 'inconclusive';
  return new Set(a).size === 1 && new Set(b).size === 1 && a[0] !== b[0]
    ? 'seed effect observed' : 'seed effect not observed';
}

let browser;
try {
  browser = await chromium.launch({ channel: 'chrome' });
  report.chrome = browser.version();
  const ctx = await browser.newContext();
  ctx.on('response', (response) => {
    const path = new URL(response.url()).pathname;
    if (path !== '/preview/' + compiler + '.wasm') return;
    assetChecks.push((async () => {
      assert.ok(response.ok(), 'compiler HTTP status');
      const digest = createHash('sha256').update(await response.body()).digest('hex');
      assert.equal(digest, compiler, 'compiler digest');
      return digest;
    })().catch(e => { fail('compiler verification: ' + e.message); return null; }));
  });
  for (let round = 1; round <= 2; ++round) {
    const page = await ctx.newPage();
    const row = { round, runs: [] };
    report.boots.push(row);
    try {
      await page.addInitScript(() => {
        window.serial = '';
        window.running = false;
        const Native = Worker;
        window.Worker = class extends Native {
          constructor(...args) {
            super(...args);
            this.addEventListener('message', ({ data }) => {
              if (data.type === 'running') window.running = true;
              if (data.type === 'output' && window.running)
                window.serial += data.value.replaceAll('\r', '');
            });
          }
        };
      });
      await page.goto('https://playground.wasys.dev/run/', { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForSelector('.xterm-helper-textarea', { state: 'attached', timeout: 30000 });
      await page.fill('#name', image);
      await page.locator('details').first().evaluate(e => { e.open = true; });
      await page.fill('#args', '["/bin/sh","-l"]');
      await page.click('#run');
      await page.waitForFunction(
        () => /# /.test(window.serial) || document.querySelector('#stage[data-mode=error]'),
        null, { timeout: 150000, polling: 50 },
      );
      row.digest = await page.locator('#digest').getAttribute('title');
      assert.equal(row.digest, image.slice(5), 'image digest');
      assert.ok(await page.evaluate(() => /# /.test(window.serial)), 'shell not ready');
      async function send(command) {
        await page.locator('.xterm-helper-textarea').focus();
        await page.keyboard.insertText(command);
        const offset = await page.evaluate(() => window.serial.length);
        await page.keyboard.press('Enter');
        return offset;
      }
      for (let i = 0; i < modes.length; ++i) {
        const mode = modes[i];
        const prefix = mode === 'default' ? '' : 'RUBY_HASH_SEED=' + mode + ' ';
        const offset = await send(prefix + "ruby -e '" + program + "'; rc=$?; echo RB''YCLI:" + i + ':$rc');
        const pattern = '^RBYCLI:' + i + ':([0-9]+)\\n';
        await page.waitForFunction(
          ({ pattern, offset }) => new RegExp(pattern, 'm').test(window.serial.slice(offset)) ||
            document.querySelector('#stage[data-mode=error]'),
          { pattern, offset }, { timeout: 125000, polling: 40 },
        );
        const found = await page.evaluate(({ pattern, offset }) => {
          const s = window.serial.slice(offset);
          const m = s.match(new RegExp(pattern, 'm'));
          return m && { code: Number(m[1]), text: s.slice(0, m.index + m[0].length) };
        }, { pattern, offset });
        const hash = found ? hashValue(found.text) : null;
        const pass = found?.code === 0 && hash !== null;
        row.runs.push({ mode, code: found?.code ?? null, hash, pass });
        console.log('RUBY_CLI', round, i, mode, found?.code, pass ? 'OK' : 'FAILED');
        if (!pass) fail('boot ' + round + ' invocation ' + i + ' failed');
      }
      await send('exit');
      await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 65000 });
      assert.equal(await page.locator('#stage').innerText(), 'Exited 0');
    } catch (e) {
      fail('boot ' + round + ': ' + e.message.slice(0, 400));
    } finally {
      await writeFile(out + '/boot-' + round + '.txt', await page.evaluate(() => window.serial || '').catch(() => ''));
      await page.close();
    }
  }
  await ctx.close();
} catch (e) {
  fail('browser: ' + e.message.slice(0, 400));
} finally {
  await browser?.close();
}
const verified = await Promise.all(assetChecks);
if (!verified.some(Boolean)) fail('pinned preview compiler was not observed');
report.seedEvidence = seedEvidence(report.boots.flatMap(b => b.runs));
try {
  const script = 'for mode in default 1 2 default 1 2 default 1 2 default 1 2; do ' +
    'if [ "$mode" = default ]; then ruby -e "$1"; else RUBY_HASH_SEED="$mode" ruby -e "$1"; fi; ' +
    'rc=$?; printf "NATIVE_CLI:%s:%s\\n" "$mode" "$rc"; done';
  const { stdout, stderr } = await exec('docker',
    ['run', '--rm', '--network', 'none', '--platform', 'linux/amd64',
      '--entrypoint', '/bin/sh', image, '-c', script, 'probe', program],
    { timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
  await writeFile(out + '/native.txt', stdout + '\nSTDERR\n' + stderr);
  const lines = Array.from(stdout.matchAll(/^NATIVE_CLI:(default|1|2):(\d+)$/gm));
  const hashes = Array.from(stdout.matchAll(/^RUBY_CLI_OK (-?\d+)$/gm), m => m[1]);
  report.native = lines.map((m, i) => ({ mode: m[1], code: Number(m[2]), hash: hashes[i] ?? null }));
  if (lines.length !== 12 || hashes.length !== 12 || report.native.some(r => r.code || r.hash === null))
    fail('native reference failed');
  report.nativeSeedEvidence = seedEvidence(report.native);
} catch (e) {
  fail('native reference: ' + e.message.slice(0, 400));
}
console.log('SEED_OBSERVATION', report.seedEvidence, report.nativeSeedEvidence);
await writeFile(out + '/results.json', JSON.stringify(report, null, 2) + '\n');
if (report.errors.length) process.exitCode = 1;
