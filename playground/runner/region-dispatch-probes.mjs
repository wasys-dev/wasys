// SPDX-License-Identifier: MIT
// Actions-only matched workload runner for short-region dispatch attribution.
import { chromium } from 'playwright-core';
import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import registry from '../registry.mjs';

const compiler = process.env.PREVIEW_DIGEST;
assert.match(compiler ?? '', /^[a-f0-9]{64}$/, 'pinned Wafex compiler digest');
const imageMapPath = process.env.C3_IMAGE_MAP_PATH;
assert.ok(imageMapPath, 'Actions-built OCI image map');
const imageMap = JSON.parse(await readFile(imageMapPath, 'utf8'));
assert.deepEqual(Object.keys(imageMap).sort(), [
  'c3-region-lua54',
  'c3-region-php84',
  'c3-region-probes',
]);
for (const image of Object.values(imageMap)) {
  assert.match(image.manifestDigest, /^sha256:[a-f0-9]{64}$/);
  assert.match(image.archiveSha256, /^[a-f0-9]{64}$/);
  assert.ok(image.compressedLayerBytes > 0 && image.compressedLayerBytes < 104857600);
}

const outputDir = 'region-dispatch-results';
await mkdir(outputDir, { recursive: true });
await mkdir(join(outputDir, 'oci'), { recursive: true });
const reportImages = Object.fromEntries(Object.entries(imageMap).map(([name, image]) => [name, {
  manifestDigest: image.manifestDigest,
  archiveSha256: image.archiveSha256,
  compressedLayerBytes: image.compressedLayerBytes,
}]));

const workloads = {
  branch_dense: {
    image: 'c3-region-probes',
    command: '/usr/local/bin/branch_dense',
    expected: /^BRANCH_DENSE_OK loops=2000000 sum=2000032000000 direct=1000000 indirect=1000000 diamond=2000000$/m,
    segments: [{ start: 'branch_dense_begin', end: 'branch_dense_complete', shape: 'short conditional diamond, direct call/return chain, indirect call, and short direct jump' }],
  },
  dual_read_stream: {
    image: 'c3-region-probes',
    command: '/usr/local/bin/dual_read_stream',
    expected: /^DUAL_READ_STREAM_OK loops=300000 reads_per_phase=1200000 stride=8 exact_address_repeats=0 streams=2 result=1440002400000$/m,
    segments: [
      { start: 'dual_setup_complete', end: 'dual_same_complete', shape: 'two monotonic read streams in one loop region' },
      { start: 'dual_same_complete', end: 'dual_split_complete', shape: 'same two streams across conditional, direct-call, and indirect-call regions' },
    ],
  },
  lua54: {
    image: 'c3-region-lua54',
    command: 'lua5.4 /opt/c3/region-lua54.lua',
    expected: /^LUA_OK version=Lua 5\.4\S* loops=300000 sum=112500450000 table_total=2399993 coroutine=4501500$/m,
    segments: [{ start: 'lua54_begin', end: 'lua54_complete', shape: 'Lua branch/table loop and coroutine yields' }],
  },
  php84: {
    image: 'c3-region-php84',
    command: 'php84 /opt/c3/region-php84.php',
    expected: /^PHP_OK version=8\.4\S* loops=250000 sum=124999625000 buckets=2249983 sha256=verified json=roundtrip zlib=roundtrip pcre=verified proc=child-ok\/7$/m,
    segments: [{ start: 'php84_begin', end: 'php84_complete', shape: 'PHP branch/hash-array loop, built-ins, and proc_open child' }],
  },
};
const order = [
  'branch_dense', 'dual_read_stream', 'lua54', 'php84',
  'php84', 'lua54', 'dual_read_stream', 'branch_dense',
];

const server = (await import('../server.mjs')).serve(0, async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const match = /^\/api\/oci\/library\/(c3-region-probes|c3-region-lua54|c3-region-php84)\/(manifests|blobs)\/([^/]+)$/.exec(url.pathname);
  if (match) {
    if (req.method !== 'GET' || req.headers['x-wasys-image'] !== '1' || url.search) {
      res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Invalid local OCI image request');
      return;
    }
    const [, imageName, kind, reference] = match;
    const image = imageMap[imageName];
    let file;
    let contentType;
    if (kind === 'manifests' && reference === 'latest') {
      file = join(image.dir, 'index.json');
      contentType = 'application/vnd.oci.image.index.v1+json';
    } else {
      const digest = /^sha256:([a-f0-9]{64})$/.exec(reference);
      if (!digest) {
        res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Invalid OCI digest');
        return;
      }
      file = join(image.dir, 'blobs', 'sha256', digest[1]);
      contentType = kind === 'manifests' ? 'application/vnd.oci.image.manifest.v1+json' : 'application/octet-stream';
    }
    try {
      const bytes = await readFile(file);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': bytes.length,
        'Cache-Control': 'no-store',
        'Cross-Origin-Resource-Policy': 'same-origin',
      }).end(bytes);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Missing OCI object');
    }
    return;
  }
  const response = await registry.fetch(
    new Request('http://127.0.0.1:' + server.address().port + req.url, { headers: req.headers }),
    {},
    { waitUntil() {} },
  );
  res.writeHead(response.status, Object.fromEntries(response.headers));
  Readable.fromWeb(response.body).on('error', (error) => res.destroy(error)).pipe(res);
});
await once(server, 'listening');

const browser = await chromium.launch({ channel: 'chrome' });
const report = {
  wafexRunId: process.env.WAFEX_RUN_ID,
  wafexSource: process.env.WAFEX_SOURCE,
  compilerArtifactId: process.env.WAFEX_ARTIFACT_ID,
  compilerArtifactDigest: process.env.WAFEX_ARTIFACT_DIGEST,
  compilerSha256: compiler,
  images: reportImages,
  settings: { instructionLimit: 64, tailChaining: true, linkedMemo: 'enabled', aslr: 'unchanged', featureOverrides: [] },
  comparison: { x86ExpRuntimeAvailable: false, method: 'paired normal-settings Wasys telemetry; upstream kwemu design used for structural comparison only' },
  runs: [],
};

function deltaBackend(before, after) {
  const keys = ['dispatchRuns', 'guestBlocks', 'retiredInstructions', 'guestFaults', 'guestSyscalls', 'unsupportedExits', 'dispatcherEntries', 'directTailHits', 'tailResolveCalls', 'tailResolveHits', 'tailResolveMisses', 'jitHits', 'jitMisses', 'jitCompiles'];
  const result = Object.fromEntries(keys.map((key) => [key, after.backend[key] - before.backend[key]]));
  result.cirChain = before.backend.chain && after.backend.chain
    ? {
        chainHits: after.backend.chain.chainHits - before.backend.chain.chainHits,
        chainHintHits: after.backend.chain.chainHintHits - before.backend.chain.chainHintHits,
        crossPageHits: after.backend.chain.crossPageHits - before.backend.chain.crossPageHits,
      }
    : null;
  return result;
}

function deltaMap(before, after) {
  const keys = new Set([...Object.keys(before.fallbackBySite ?? {}), ...Object.keys(after.fallbackBySite ?? {})]);
  return Object.fromEntries([...keys].sort().map((key) => [
    key,
    (after.fallbackBySite?.[key] ?? 0) - (before.fallbackBySite?.[key] ?? 0),
  ]));
}

function summarizeSegments(workload, telemetry) {
  const phases = telemetry.phases ?? [];
  return workload.segments.map((segment) => {
    const startIndex = phases.findIndex((phase) => phase.phase === segment.start);
    const endIndex = phases.findIndex((phase, index) => index > startIndex && phase.phase === segment.end);
    assert.ok(startIndex >= 0 && endIndex > startIndex, `phase markers ${segment.start} -> ${segment.end}`);
    const before = phases[startIndex];
    const after = phases[endIndex];
    assert.ok(before.backend && after.backend, 'backend stats available at phase boundaries');
    const fallbackBySite = deltaMap(before, after);
    const slowMemoryFallbacks = after.slowMemoryFallbacks - before.slowMemoryFallbacks;
    const segmentSummary = {
      shape: segment.shape,
      backendCounters: deltaBackend(before, after),
      compileCalls: after.compileCalls - before.compileCalls,
      emittedBlocks: after.emittedBlocks - before.emittedBlocks,
      uniqueCompilePcs: after.phaseUniquePcs,
      uniqueCompilePcCount: after.phaseUniquePcs.length,
      slowMemoryFallbacks,
      fallbackBySite,
      durationMs: Math.round(after.atMs - before.atMs),
      internalReads: null,
      internalReadsEvidence: 'not exported by the guest ABI for general application code',
    };
    if (workload.image === 'c3-region-probes' && workload.command.includes('dual_read_stream')) {
      const sites = segment.start === 'dual_setup_complete'
        ? ['same_a0', 'same_b0', 'same_a1', 'same_b1']
        : ['split_a0', 'split_b0', 'split_a1', 'split_a1_alt', 'split_b1', 'split_b1_alt'];
      const classifiedFallbacks = sites.reduce((sum, site) => sum + (fallbackBySite[site] ?? 0), 0);
      const allFallbacks = Object.values(fallbackBySite).reduce((sum, value) => sum + value, 0);
      const expectedLoads = 1200000;
      if (classifiedFallbacks === allFallbacks) {
        segmentSummary.internalReads = expectedLoads - classifiedFallbacks;
        segmentSummary.internalReadsEvidence = `explicit volatile x86 load-site count (${expectedLoads}) minus load-site-classified WafexMemoryLoad fallbacks`;
      } else {
        segmentSummary.internalReadsEvidence = 'unclassified fallback PCs prevent exact internal-read attribution';
      }
      segmentSummary.explicitGuestLoads = expectedLoads;
      assert.ok(segmentSummary.internalReads === null || segmentSummary.internalReads >= 0, 'non-negative dual-stream internal read count');
      segmentSummary.loadSiteFallbacks = Object.fromEntries(sites.map((site) => [site, fallbackBySite[site] ?? 0]));
      segmentSummary.framePcReads = after.framePcReads - before.framePcReads;
    }
    return { ...segmentSummary, startPhase: segment.start, endPhase: segment.end };
  });
}

try {
  for (let index = 0; index < order.length; index++) {
    const workloadName = order[index];
    const workload = workloads[workloadName];
    const repetition = report.runs.filter((row) => row.workload === workloadName).length + 1;
    const imageRef = workload.image + ':latest';
    const expectedImageDigest = imageMap[workload.image].manifestDigest;
    const row = {
      workload: workloadName,
      repetition,
      imageRef,
      expectedImageDigest,
      resolvedImageDigest: null,
      rc: null,
      arch: null,
      pass: false,
      guestCleanExit: false,
      outputMarker: null,
      wallMs: null,
      compilerResponses: [],
      shutdown: null,
      segments: [],
    };
    report.runs.push(row);
    const context = await browser.newContext();
    const page = await context.newPage();
    const shutdowns = [];
    let shutdownResolve;
    const shutdownEvent = new Promise((resolve) => { shutdownResolve = resolve; });
    page.on('console', (message) => {
      const value = message.text();
      if (value.startsWith('Image shutdown ')) {
        try {
          const shutdown = JSON.parse(value.slice(15));
          shutdowns.push(shutdown);
          shutdownResolve(shutdown);
        } catch {}
      }
    });
    page.on('response', (response) => {
      if (new URL(response.url()).pathname !== '/preview/' + compiler + '.wasm') return;
      row.compilerResponses.push((async () => {
        assert.ok(response.ok(), 'pinned compiler response');
        return createHash('sha256').update(await response.body()).digest('hex');
      })());
    });
    await page.addInitScript(() => {
      window.serial = '';
      const NativeWorker = Worker;
      window.Worker = class extends NativeWorker {
        constructor(...args) {
          super(...args);
          this.addEventListener('message', ({ data }) => {
            if (data.type === 'output') window.serial += data.value.replaceAll('\r', '');
          });
        }
      };
    });
    try {
      const originalWorker = await readFile('dist/run/worker.mjs', 'utf8');
      const replacements = [
        ["import { createLinkedMemo } from './linked-memo.mjs';", "import { createLinkedMemo } from './linked-memo.mjs';\nimport { installRegionProbeObserver, wrapRegionProbeImports, observeRegionProbeOutput, finishRegionProbeTelemetry } from './region-probe-instrument.mjs';"],
        ['let vm;', 'installRegionProbeObserver();\nlet vm;'],
        ['const raw = { ...imports.wafex };', 'const raw = { ...imports.wafex };\n        wrapRegionProbeImports(imports, raw);'],
        ['send(\'output\', part);', 'observeRegionProbeOutput(part);\n        send(\'output\', part);'],
        ['const { code } = await vm.exited;\n    await vm.close();', 'const { code } = await vm.exited;\n    const telemetry = finishRegionProbeTelemetry();\n    await vm.close();'],
        ['const reuse = {\n      calls,', 'const reuse = {\n      telemetry,\n      calls,'],
      ];
      let instrumentedWorker = originalWorker;
      for (const [from, to] of replacements) {
        assert.ok(instrumentedWorker.includes(from), `worker instrumentation anchor: ${from.slice(0, 48)}`);
        instrumentedWorker = instrumentedWorker.replace(from, to);
      }
      await page.route('**/run/worker.mjs', async (route) =>
        route.fulfill({ response: await route.fetch(), body: instrumentedWorker }),
      );
      await page.goto('http://127.0.0.1:' + server.address().port + '/run/', { waitUntil: 'domcontentloaded' });
      await page.fill('#name', imageRef);
      await page.locator('details').first().evaluate((element) => { element.open = true; });
      await page.fill('#args', '["/bin/sh","-l"]');
      await page.click('#run');
      await page.waitForFunction(
        () => /# /.test(window.serial) || document.querySelector('#stage[data-mode=error]'),
        null,
        { timeout: 180000, polling: 50 },
      );
      assert.ok(await page.evaluate(() => /# /.test(window.serial)), 'Alpine shell prompt');
      row.resolvedImageDigest = await page.locator('#digest').getAttribute('title');
      assert.equal(row.resolvedImageDigest, expectedImageDigest, 'resolved OCI manifest digest');

      const script = `set -eu\ntest "$(uname -m)" = x86_64\necho "C3_ARCH=$(uname -m)"\n${workload.command}\n`;
      const encoded = Buffer.from(script, 'utf8').toString('base64');
      const base64Path = `/tmp/c3-${workloadName}-${repetition}.b64`;
      let stageSequence = 0;
      async function sendLine(command) {
        const marker = `C3_STAGE_OK_${workloadName}_${repetition}_${stageSequence++}`;
        const offset = await page.evaluate(() => window.serial.length);
        await page.locator('.xterm-helper-textarea').focus();
        await page.keyboard.insertText(`${command} && printf '\\n${marker}\\n'`);
        await page.keyboard.press('Enter');
        await page.waitForFunction(
          ({ offset: start, marker: expected }) => window.serial.slice(start).split('\n').some((line) => line.replaceAll('\r', '') === expected) ||
            document.querySelector('#stage[data-mode=error]'),
          { offset, marker },
          { timeout: 90000, polling: 50 },
        );
      }
      await sendLine(`: > '${base64Path}'`);
      for (const chunk of encoded.match(/.{1,600}/g) ?? [])
        await sendLine(`printf '%s' '${chunk}' >> '${base64Path}'`);
      const outputOffset = await page.evaluate(() => window.serial.length);
      const donePattern = `C3_APP_DONE:${workloadName}:${repetition}:`;
      const runCommand = `base64 -d '${base64Path}' >/tmp/c3-${workloadName}-${repetition}.sh && /bin/sh /tmp/c3-${workloadName}-${repetition}.sh; rc=$?; printf '\\n${donePattern}%s\\n' "$rc"`;
      const startedAt = await page.evaluate(() => performance.now());
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.insertText(runCommand);
      await page.keyboard.press('Enter');
      await page.waitForFunction(
        ({ marker, offset }) => {
          const visible = window.serial.slice(offset).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replaceAll('\r', '');
          return visible.split('\n').some((line) => {
            const candidate = line.trim();
            return candidate.startsWith(marker) && /^\d+$/.test(candidate.slice(marker.length));
          }) || document.querySelector('#stage[data-mode=error]');
        },
        { marker: donePattern, offset: outputOffset },
        { timeout: 600000, polling: 50 },
      );
      const finishedAt = await page.evaluate(() => performance.now());
      const serial = await page.evaluate(() => window.serial);
      const normalized = serial.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replaceAll('\r', '');
      const doneLine = normalized.split('\n').map((line) => line.trim()).find((line) => line.startsWith(donePattern));
      const rcText = doneLine?.slice(donePattern.length) ?? '';
      row.rc = /^\d+$/.test(rcText) ? Number(rcText) : null;
      row.arch = normalized.match(/^C3_ARCH=(\S+)$/m)?.[1] ?? null;
      row.outputMarker = normalized.match(workload.expected)?.[0] ?? null;
      row.wallMs = Math.round(finishedAt - startedAt);
      row.pass = row.rc === 0 && row.outputMarker !== null && row.arch === 'x86_64';

      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.insertText('exit');
      await page.keyboard.press('Enter');
      await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 90000 });
      row.guestStage = await page.locator('#stage').innerText();
      row.guestCleanExit = row.guestStage === 'Exited 0';
      await shutdownEvent;
      row.shutdown = shutdowns.at(-1) ?? null;
      row.compilerResponses = await Promise.all(row.compilerResponses);
      assert.ok(row.compilerResponses.length > 0, 'pinned preview compiler was fetched');
      assert.ok(row.compilerResponses.every((digest) => digest === compiler), 'compiler response digest');
      assert.equal(row.guestCleanExit, true, 'guest clean exit');
      assert.equal(row.shutdown?.compilerClosed, true, 'compiler closed');
      assert.equal(row.shutdown?.active, 0, 'zero active slots');
      assert.ok(row.shutdown?.installed > 0, 'slot installations observed');
      assert.equal(row.shutdown?.installed, row.shutdown?.released, 'balanced slot releases');
      assert.equal(row.shutdown?.id, row.resolvedImageDigest, 'shutdown image identity');
      assert.ok(row.pass, `${workloadName} exact output and exit: rc=${row.rc} arch=${row.arch} output=${row.outputMarker}`);
      assert.ok(row.wallMs > 0, 'same-run workload wall time');
      const telemetry = row.shutdown?.reuse?.telemetry;
      assert.equal(telemetry?.backendAvailable, true, 'dispatcher/tail-chain backend stats available');
      assert.equal(telemetry?.memoryFallbackObserverInstalled, true, 'slow memory fallback observer installed');
      assert.ok(telemetry?.phases?.length > 0, 'phase telemetry captured');
      row.telemetry = telemetry;
      row.segments = summarizeSegments(workload, telemetry);
      console.log('C3_REGION_RESULT', JSON.stringify({
        workload: row.workload,
        repetition: row.repetition,
        rc: row.rc,
        arch: row.arch,
        outputMarker: row.outputMarker,
        wallMs: row.wallMs,
        imageDigest: row.resolvedImageDigest,
        closure: {
          guestCleanExit: row.guestCleanExit,
          installed: row.shutdown.installed,
          released: row.shutdown.released,
          active: row.shutdown.active,
          compilerClosed: row.shutdown.compilerClosed,
        },
        segments: row.segments,
      }));
      await writeFile(join(outputDir, `${workloadName}-${repetition}.log`), serial);
    } catch (error) {
      row.error = String(error?.message ?? error).slice(0, 800);
      row.stage = await page.locator('#stage').innerText().catch(() => null);
      row.bootLog = await page.locator('#boot-log').innerText().catch(() => '');
      row.serialTail = (await page.evaluate(() => window.serial).catch(() => '')).slice(-16000);
      await Promise.allSettled(row.compilerResponses);
      try {
        if (await page.locator('#stage[data-mode=on]').count()) {
          await page.locator('.xterm-helper-textarea').focus();
          await page.keyboard.insertText('exit');
          await page.keyboard.press('Enter');
          await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 90000 });
          if (await page.locator('#stage').innerText() === 'Exited 0') {
            await shutdownEvent;
            row.shutdown = shutdowns.at(-1) ?? null;
          }
        }
      } catch (cleanupError) {
        row.cleanupError = String(cleanupError?.message ?? cleanupError).slice(0, 400);
      }
      await writeFile(join(outputDir, `${workloadName}-${repetition}.log`), await page.evaluate(() => window.serial).catch(() => row.serialTail ?? ''));
      console.error('C3_REGION_FAILED', workloadName, repetition, row.error, JSON.stringify(row.shutdown));
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}

await writeFile(join(outputDir, 'results.json'), JSON.stringify(report, null, 2) + '\n');
if (report.runs.length !== order.length || report.runs.some((row) => !row.pass || !row.guestCleanExit || row.shutdown?.active !== 0 || row.shutdown?.installed !== row.shutdown?.released || row.shutdown?.compilerClosed !== true))
  process.exitCode = 1;
