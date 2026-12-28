// SPDX-License-Identifier: MIT
// Reproduce the paired-oci-chrome Ruby startup failure. Never discard a failed run.
import { chromium } from 'playwright-core';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const image = 'ruby:4.0-alpine';
const expected = /ruby 4\.0\.10 \([^\r\n]*\) \+PRISM \[x86_64-linux-musl\]/;
const out = 'ruby-artifacts';
await mkdir(out, { recursive: true });
const results = { compiler: process.env.RUBY_COMPILER_WASM ? 'pr144' : 'published', image, boots: [], native: null, errors: [] };
let browser, digest, compilerServed = false;

function fail(message) {
  results.errors.push(message);
  console.error('FAIL', message);
}

async function boot(ctx, round) {
  const page = await ctx.newPage();
  const row = { round, runs: [] };
  results.boots.push(row);
  try {
    // Capture the worker output before xterm transforms or scrolls it away.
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
    await page.goto('https://playground.wasys.dev/run/', {
      waitUntil: 'domcontentloaded',
      timeout: 45000,
    });
    await page.waitForSelector('.xterm-helper-textarea', { state: 'attached', timeout: 30000 });
    await page.fill('#name', image);
    await page.locator('details').first().evaluate((e) => (e.open = true));
    await page.fill('#args', '["/bin/sh","-l"]');
    await page.click('#run');
    await page.waitForFunction(
      () => /# /.test(window.serial) || document.querySelector('#stage[data-mode=error]'),
      null,
      { timeout: 150000, polling: 50 },
    );
    const state = await page.evaluate(() => ({
      serial: window.serial,
      digest: document.getElementById('digest')?.title,
      stage: document.getElementById('stage')?.textContent,
    }));
    if (!/# /.test(state.serial)) throw Error('Boot failed: ' + state.stage);
    if (!/^sha256:[0-9a-f]{64}$/.test(state.digest || ''))
      throw Error('Missing resolved image digest');
    row.digest = state.digest;
    if (digest && digest !== row.digest) throw Error('Image digest changed between boots');
    digest = row.digest;
    console.log('BOOT', round, digest, state.stage);

    async function line(command) {
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.insertText(command);
      const offset = await page.evaluate(() => window.serial.length);
      await page.keyboard.press('Enter');
      return offset;
    }
    async function waitLine(pattern, offset) {
      await page.waitForFunction(
        ({ pattern, offset }) =>
          new RegExp(pattern, 'm').test(window.serial.slice(offset)) ||
          document.querySelector('#stage[data-mode=error]'),
        { pattern, offset },
        { timeout: 125000, polling: 40 },
      );
      return await page.evaluate(
        ({ pattern, offset }) => {
          const s = window.serial.slice(offset);
          const m = s.match(new RegExp(pattern, 'm'));
          return m ? { code: Number(m[1]), text: s.slice(0, m.index + m[0].length) } : null;
        },
        { pattern, offset },
      );
    }

    const probe = await readFile(process.env.RUBY_METHOD_PROBE, 'base64');
    if (!probe.length || probe.length > 100000) throw Error('Invalid probe size');
    await line('rm -f /tmp/ruby-probe.b64');
    for (let pos = 0; pos < probe.length; pos += 1000) {
      const chunk = probe.slice(pos, pos + 1000);
      const off = await line("printf %s '" + chunk + "' >> /tmp/ruby-probe.b64; echo RB''YCHUNK");
      if (!(await waitLine('^RBYCHUNK\\n', off))) throw Error('Probe transfer failed');
    }
    const install = await line('base64 -d /tmp/ruby-probe.b64 > /tmp/ruby-probe.so; rc=$?; echo RB' + "''" + 'YINSTALL:$rc');
    const installed = await waitLine('^RBYINSTALL:([0-9]+)\\n', install);
    if (!installed || installed.code !== 0) throw Error('Probe installation failed');

    // Each process is a separate invocation, as in pair.mjs. Fixed count; any
    // failure makes the job fail even if later invocations succeed.
    for (let i = 1; i <= 6; ++i) {
      const offset = await line('LD_PRELOAD=/tmp/ruby-probe.so ruby -v; rc=$?; echo RB' + "''" + 'YDONE:' + i + ':$rc');
      const found = await waitLine('^RBYDONE:' + i + ':([0-9]+)\n', offset);
      if (!found) throw Error('Missing completion marker for invocation ' + i);
      const pass = found.code === 0 && expected.test(found.text) && found.text.includes('METHOD_PROBE_ACTIVE');
      row.runs.push({ invocation: i, code: found.code, pass });
      console.log('RUBY', round, i, found.code, pass ? 'OK' : 'FAILED');
      if (!pass) {
        fail('boot ' + round + ' invocation ' + i + ' exit ' + found.code);
        console.log('CRASH_EXCERPT', found.text.slice(0, 4000));
      }
      if (i === 1) {
        const at = await line('uname -m; cat /proc/sys/kernel/randomize_va_space; echo RB' + "''" + 'YMETA:$?');
        const meta = await waitLine('^RBYMETA:([0-9]+)\n', at);
        if (!meta || meta.code !== 0) throw Error('Guest metadata failed');
        row.metadata = meta.text.slice(-500);
      }
    }
    const end = await line('exit');
    void end;
    await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 65000 });
    row.shutdown = await page.locator('#stage').innerText();
    if (row.shutdown !== 'Exited 0') fail('boot ' + round + ' shutdown: ' + row.shutdown);
  } catch (error) {
    row.error = String(error.message || error).slice(0, 500);
    fail('boot ' + round + ': ' + row.error);
  } finally {
    const serial = await page.evaluate(() => window.serial || '').catch(() => '');
    await writeFile(out + '/boot-' + round + '.txt', serial);
    await page.close();
  }
}

try {
  browser = await chromium.launch({ channel: 'chrome' });
  results.chrome = browser.version();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 }, serviceWorkers: 'block' });
  if (process.env.RUBY_COMPILER_WASM) {
    await ctx.route('**/__ruby/compiler.wasm', (route) => {
      compilerServed = true;
      return route.fulfill({ path: process.env.RUBY_COMPILER_WASM, contentType: 'application/wasm' });
    });
    await ctx.route('**/run/worker.mjs', async (route) => {
      const response = await route.fetch();
      const source = await response.text();
      const needle = 'vm = await createKernel({';
      if (!source.includes(needle)) throw Error('Unexpected hosted worker');
      const setup = "const kbytes = await (await fetch('/v0.1.0/x86_64/hybrid/kernel32.wasm')).arrayBuffer();" +
        "const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', kbytes)), b => b.toString(16).padStart(2,'0')).join('');" +
        "if (hash !== '7b8e0ebd7ca6108396f94a636a20aca92ff0b88b044a02851b24a87fc09d5b9d') throw Error('Kernel digest mismatch');" +
        "const kernel = await WebAssembly.compile(kbytes);" +
        "const compiler = await WebAssembly.compileStreaming(fetch('/__ruby/compiler.wasm'));";
      return route.fulfill({ response, body: source.replace(needle, setup +
        'vm = await createKernel({ wafexRuntime: {kernel, compiler, mode: "jit"},') });
    });
  }
  for (let round = 1; round <= 2; ++round) await boot(ctx, round);
  await ctx.close();
  if (process.env.RUBY_COMPILER_WASM && !compilerServed)
    fail('candidate compiler was never requested');
} catch (error) {
  fail('browser: ' + String(error.message || error).slice(0, 500));
} finally {
  await browser?.close();
}

// Same linux/amd64 image manifest, libc and Ruby as the browser. Docker runs
// natively on the Actions host; this is a reference, not a fallback.
if (digest) {
  const script =
    'for i in 1 2 3 4 5 6 7 8 9 10 11 12; do ' +
    'ruby -v; rc=$?; printf "NATIVE_RUBY:%s:%s\n" "$i" "$rc"; done';
  try {
    const { stdout, stderr } = await exec(
      'docker',
      ['run', '--rm', '--network', 'none', '--platform', 'linux/amd64',
        '--entrypoint', '/bin/sh', 'ruby@' + digest, '-l', '-c', script],
      { timeout: 180000, maxBuffer: 8 * 1024 * 1024 },
    );
    await writeFile(out + '/native.txt', stdout + '\nSTDERR\n' + stderr);
    const codes = Array.from(stdout.matchAll(/^NATIVE_RUBY:(\d+):(\d+)$/gm),
      (m) => [Number(m[1]), Number(m[2])]);
    results.native = { digest, codes };
    if (codes.length !== 12 || codes.some(([i, code], n) => i !== n + 1 || code !== 0) ||
        (stdout.match(/ruby 4\.0\.10 \([^\r\n]*\) \+PRISM \[x86_64-linux-musl\]/g) || []).length !== 12)
      fail('native reference failed');
    console.log('NATIVE', JSON.stringify(results.native));
  } catch (error) {
    fail('native reference: ' + String(error.message || error).slice(0, 500));
    await writeFile(out + '/native.txt', String(error.stdout || '') + '\n' + String(error.stderr || ''));
  }
} else {
  fail('no resolved digest for native reference');
}
await writeFile(out + '/results.json', JSON.stringify(results, null, 2) + '\n');
if (results.errors.length) process.exitCode = 1;
