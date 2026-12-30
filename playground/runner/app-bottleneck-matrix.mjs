// SPDX-License-Identifier: MIT
// Actions-only matched real-app compile and dispatch matrix.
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
const imageMap = JSON.parse(await readFile(process.env.C3_IMAGE_MAP_PATH, 'utf8'));
assert.deepEqual(Object.keys(imageMap).sort(), [
  'c3-app-bottleneck-gcc',
  'c3-app-bottleneck-php',
  'c3-app-bottleneck-runtime',
]);
for (const image of Object.values(imageMap)) {
  assert.match(image.manifestDigest, /^sha256:[a-f0-9]{64}$/);
  assert.match(image.archiveSha256, /^[a-f0-9]{64}$/);
  assert.ok(image.compressedLayerBytes > 0 && image.compressedLayerBytes < 104857600);
}

const outputDir = 'app-bottleneck-results';
await mkdir(outputDir, { recursive: true });
await mkdir(join(outputDir, 'oci'), { recursive: true });
const reportImages = Object.fromEntries(Object.entries(imageMap).map(([name, image]) => [name, {
  manifestDigest: image.manifestDigest,
  archiveSha256: image.archiveSha256,
  compressedLayerBytes: image.compressedLayerBytes,
}]));

const workloads = [
  {
    name: 'php84_pcre_jit1',
    image: 'c3-app-bottleneck-php',
    command: "printf 'C3_PHASE|php84|startup_begin\\n'; php84 -d pcre.jit=1 /opt/c3/app-bottleneck-php.php",
    expected: /^PHP_OK version=8\.4\S* pcre_jit=1 loops=50000 sum=4999925000 buckets=449956 sha256=verified json=roundtrip zlib=roundtrip pcre=verified proc=child-ok\/7$/m,
    expectedPcreJit: '1',
    segments: [
      ['php84_startup_begin', 'php84_startup_complete', 'PHP interpreter and extension startup'],
      ['php84_branch_hash_begin', 'php84_branch_hash_complete', 'PHP branch and hash-array loop'],
      ['php84_sha256_begin', 'php84_sha256_complete', 'PHP SHA-256'],
      ['php84_json_begin', 'php84_json_complete', 'PHP JSON roundtrip'],
      ['php84_zlib_begin', 'php84_zlib_complete', 'PHP zlib roundtrip'],
      ['php84_pcre_begin', 'php84_pcre_complete', 'PHP PCRE preg_match_all'],
      ['php84_proc_open_begin', 'php84_proc_open_complete', 'PHP proc_open child'],
    ],
  },
  {
    name: 'php84_pcre_jit0',
    image: 'c3-app-bottleneck-php',
    command: "printf 'C3_PHASE|php84|startup_begin\\n'; php84 -d pcre.jit=0 /opt/c3/app-bottleneck-php.php",
    expected: /^PHP_OK version=8\.4\S* pcre_jit=0 loops=50000 sum=4999925000 buckets=449956 sha256=verified json=roundtrip zlib=roundtrip pcre=verified proc=child-ok\/7$/m,
    expectedPcreJit: '0',
    segments: [
      ['php84_startup_begin', 'php84_startup_complete', 'PHP interpreter and extension startup'],
      ['php84_branch_hash_begin', 'php84_branch_hash_complete', 'PHP branch and hash-array loop'],
      ['php84_sha256_begin', 'php84_sha256_complete', 'PHP SHA-256'],
      ['php84_json_begin', 'php84_json_complete', 'PHP JSON roundtrip'],
      ['php84_zlib_begin', 'php84_zlib_complete', 'PHP zlib roundtrip'],
      ['php84_pcre_begin', 'php84_pcre_complete', 'PHP PCRE preg_match_all'],
      ['php84_proc_open_begin', 'php84_proc_open_complete', 'PHP proc_open child'],
    ],
  },
  {
    name: 'ruby3',
    image: 'c3-app-bottleneck-runtime',
    command: "printf 'C3_PHASE|ruby3|startup_begin\\n'; ruby /opt/c3/app-bottleneck-ruby.rb",
    expected: /^RUBY_OK version=3\.\S+ loops=50000 sum=4999925000 buckets=449956 matches=512 sha256=verified$/m,
    segments: [
      ['ruby3_startup_begin', 'ruby3_startup_complete', 'Ruby interpreter startup'],
      ['ruby3_loop_begin', 'ruby3_loop_complete', 'Ruby branch and hash loop'],
      ['ruby3_regex_begin', 'ruby3_regex_complete', 'Ruby regex and digest'],
    ],
  },
  {
    name: 'perl5',
    image: 'c3-app-bottleneck-runtime',
    command: "printf 'C3_PHASE|perl5|startup_begin\\n'; perl /opt/c3/app-bottleneck-perl.pl",
    expected: /^PERL_OK version=v5\.\S+ loops=50000 sum=4999925000 buckets=449956 matches=512 regex=verified$/m,
    segments: [
      ['perl5_startup_begin', 'perl5_startup_complete', 'Perl interpreter startup'],
      ['perl5_loop_begin', 'perl5_loop_complete', 'Perl branch and hash loop'],
      ['perl5_regex_begin', 'perl5_regex_complete', 'Perl regex'],
    ],
  },
  {
    name: 'sqlite3',
    image: 'c3-app-bottleneck-runtime',
    command: "printf 'C3_PHASE|sqlite3|startup_begin\\n'; /opt/c3/app-bottleneck-sqlite.sh",
    expected: /^SQLITE_OK version=\S+ rows=1000 sum=1501500 groups=17 rollback=ok integrity=ok$/m,
    additionalExpected: [
      /^SQLITE_QUERY rows=1000 sum=4504500$/m,
      /^SQLITE_TRANSACTION rollback=ok$/m,
      /^SQLITE_INTEGRITY result=ok$/m,
      /^SQLITE_AGGREGATE rows=1000 sum=1501500 groups=17$/m,
      /^SQLITE_SPIN total=5000050000$/m,
    ],
    segments: [
      ['runner_command_begin', 'runner_command_complete', 'inclusive full SQLite command', true],
      ['runner_command_begin', 'sqlite3_startup_begin', 'outer shell setup before SQLite'],
      ['sqlite3_startup_begin', 'sqlite3_startup_complete', 'SQLite CLI startup'],
      ['sqlite3_schema_begin', 'sqlite3_schema_complete', 'SQLite schema creation'],
      ['sqlite3_insert_begin', 'sqlite3_insert_complete', 'SQLite recursive bulk insert'],
      ['sqlite3_index_begin', 'sqlite3_index_complete', 'SQLite index creation'],
      ['sqlite3_join_begin', 'sqlite3_join_complete', 'SQLite indexed join'],
      ['sqlite3_transaction_begin', 'sqlite3_transaction_complete', 'SQLite transaction and rollback'],
      ['sqlite3_integrity_begin', 'sqlite3_integrity_complete', 'SQLite integrity check'],
      ['sqlite3_aggregate_begin', 'sqlite3_aggregate_complete', 'SQLite aggregate and group query'],
      ['sqlite3_recursive_sum_begin', 'sqlite3_recursive_sum_complete', 'SQLite recursive sum'],
      ['sqlite3_final_verification_begin', 'sqlite3_final_verification_complete', 'SQLite final exact-output verification'],
      ['sqlite3_shutdown_begin', 'sqlite3_shutdown_complete', 'SQLite CLI shutdown'],
      ['sqlite3_shutdown_complete', 'runner_command_complete', 'outer shell cleanup after SQLite'],
    ],
  },
  {
    name: 'sqlite3_syscall_trace',
    image: 'c3-app-bottleneck-runtime',
    command: "printf 'C3_PHASE|sqlite3|startup_begin\\n'; C3_SYSCALL_TRACE=1 /opt/c3/app-bottleneck-sqlite.sh",
    expected: /^SQLITE_OK version=\S+ rows=1000 sum=1501500 groups=17 rollback=ok integrity=ok$/m,
    additionalExpected: [
      /^SQLITE_QUERY rows=1000 sum=4504500$/m,
      /^SQLITE_TRANSACTION rollback=ok$/m,
      /^SQLITE_INTEGRITY result=ok$/m,
      /^SQLITE_AGGREGATE rows=1000 sum=1501500 groups=17$/m,
      /^SQLITE_SPIN total=5000050000$/m,
    ],
    diagnosticTrace: true,
    segments: [
      ['runner_command_begin', 'runner_command_complete', 'inclusive full SQLite command', true],
      ['runner_command_begin', 'sqlite3_startup_begin', 'outer shell setup before SQLite'],
      ['sqlite3_startup_begin', 'sqlite3_startup_complete', 'SQLite CLI startup'],
      ['sqlite3_schema_begin', 'sqlite3_schema_complete', 'SQLite schema creation'],
      ['sqlite3_insert_begin', 'sqlite3_insert_complete', 'SQLite recursive bulk insert'],
      ['sqlite3_index_begin', 'sqlite3_index_complete', 'SQLite index creation'],
      ['sqlite3_join_begin', 'sqlite3_join_complete', 'SQLite indexed join'],
      ['sqlite3_transaction_begin', 'sqlite3_transaction_complete', 'SQLite transaction and rollback'],
      ['sqlite3_integrity_begin', 'sqlite3_integrity_complete', 'SQLite integrity check'],
      ['sqlite3_aggregate_begin', 'sqlite3_aggregate_complete', 'SQLite aggregate and group query'],
      ['sqlite3_recursive_sum_begin', 'sqlite3_recursive_sum_complete', 'SQLite recursive sum'],
      ['sqlite3_final_verification_begin', 'sqlite3_final_verification_complete', 'SQLite final exact-output verification'],
      ['sqlite3_shutdown_begin', 'sqlite3_shutdown_complete', 'SQLite CLI shutdown'],
      ['sqlite3_shutdown_complete', 'runner_command_complete', 'outer shell cleanup after SQLite'],
    ],
  },
  {
    name: 'gcc15',
    image: 'c3-app-bottleneck-gcc',
    command: "printf 'C3_PHASE|gcc15|startup_begin\\n'; /opt/c3/app-bottleneck-gcc.sh",
    expected: /^GCC_OK threads=40000 cas=40000 signals=1 mmap=verified qsort=5050 matrix=2080\.0$/m,
    expectedGccVersion: /^15\.2(?:\.|$)/,
    segments: [
      ['runner_command_begin', 'runner_command_complete', 'inclusive full GCC command', true],
      ['runner_command_begin', 'gcc15_startup_begin', 'outer shell setup before GCC'],
      ['gcc15_startup_begin', 'gcc15_startup_complete', 'GCC guest startup'],
      ['gcc15_driver_discovery_begin', 'gcc15_driver_discovery_complete', 'GCC target and driver discovery'],
      ['gcc15_compile_begin', 'gcc15_compile_complete', 'GCC compile, assembler and linker process chain'],
      ['gcc15_compute_begin', 'gcc15_compute_complete', 'compiled pthread, atomic, signal, mmap and SSE2 workload'],
      ['gcc15_run_complete', 'runner_command_complete', 'outer shell cleanup after GCC'],
    ],
  },
  {
    name: 'gcc15_syscall_trace',
    image: 'c3-app-bottleneck-gcc',
    command: "printf 'C3_PHASE|gcc15|startup_begin\\n'; C3_SYSCALL_TRACE=1 /opt/c3/app-bottleneck-gcc.sh",
    expected: /^GCC_OK threads=40000 cas=40000 signals=1 mmap=verified qsort=5050 matrix=2080\.0$/m,
    expectedGccVersion: /^15\.2(?:\.|$)/,
    diagnosticTrace: true,
    segments: [
      ['runner_command_begin', 'runner_command_complete', 'inclusive full GCC command', true],
      ['runner_command_begin', 'gcc15_startup_begin', 'outer shell setup before GCC'],
      ['gcc15_startup_begin', 'gcc15_startup_complete', 'GCC guest startup'],
      ['gcc15_driver_discovery_begin', 'gcc15_driver_discovery_complete', 'GCC target and driver discovery'],
      ['gcc15_compile_begin', 'gcc15_compile_complete', 'GCC compile, assembler and linker process chain'],
      ['gcc15_compute_begin', 'gcc15_compute_complete', 'compiled pthread, atomic, signal, mmap and SSE2 workload'],
      ['gcc15_run_complete', 'runner_command_complete', 'outer shell cleanup after GCC'],
    ],
  },
  {
    name: 'python312',
    image: 'c3-app-bottleneck-runtime',
    command: "printf 'C3_PHASE|python312|startup_begin\\n'; python3 /opt/c3/app-bottleneck-python.py",
    expected: /^PYTHON_OK version=3\.12 loops=50000 sum=4999925000 buckets=449956 matches=512 json=roundtrip$/m,
    segments: [
      ['python312_startup_begin', 'python312_startup_complete', 'Python interpreter startup'],
      ['python312_loop_begin', 'python312_loop_complete', 'Python branch and dictionary loop'],
      ['python312_json_regex_begin', 'python312_json_regex_complete', 'Python JSON and regex'],
    ],
  },
];

const server = (await import('../server.mjs')).serve(0, async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const match = /^\/api\/oci\/library\/(c3-app-bottleneck-gcc|c3-app-bottleneck-php|c3-app-bottleneck-runtime)\/(manifests|blobs)\/([^/]+)$/.exec(url.pathname);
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
  settings: {
    instructionLimit: 64,
    tailChaining: true,
    linkedMemo: 'enabled',
    aslr: 'unchanged',
    featureOverrides: [],
  },
  observer: {
    mode: 'compile counters and unique-PC set only; no compile input hashing',
    inputFingerprinting: false,
    memoryLoadWrapped: false,
    preRALowerCallsAvailable: false,
  },
  runs: [],
};

function delta(before, after, keys) {
  if (!before || !after) return null;
  return Object.fromEntries(keys.map((key) => [key, after[key] - before[key]]));
}

function rawStatsDelta(before, after) {
  const left = before?.rawStatsWords;
  const right = after?.rawStatsWords;
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== 32 || right.length !== 32) return null;
  return right.map((value, index) => (BigInt(value) - BigInt(left[index])).toString());
}

function summarizeSegments(workload, telemetry) {
  const result = [];
  for (const [startName, endName, shape, inclusive = false] of workload.segments) {
    const startIndex = telemetry.phases.findIndex((phase) => phase.phase === startName);
    const endIndex = telemetry.phases.findIndex((phase, index) => index > startIndex && phase.phase === endName);
    if (startIndex < 0 || endIndex <= startIndex) {
      result.push({ startPhase: startName, endPhase: endName, shape, available: false });
      continue;
    }
    const before = telemetry.phases[startIndex];
    const after = telemetry.phases[endIndex];
    const compileKeys = ['compileCalls', 'successfulRegions', 'decodedX86Instructions', 'limitOneCompileCalls'];
    const backendKeys = [
      'dispatcherEntries', 'directTailHits', 'tailResolveCalls', 'tailResolveHits',
      'tailResolveMisses', 'backendCompiles', 'evictions', 'invalidations', 'guestFaultStops',
    ];
    const compileDelta = delta(before, after, compileKeys);
    compileDelta.uniqueCompilePcCount = inclusive
      ? after.workloadUniqueCompilePcCount
      : after.phaseUniqueCompilePcCount;
    compileDelta.backendStatsWordDeltas = rawStatsDelta(before.backend, after.backend);
    compileDelta.averageDecodedInstructionsPerRegion = compileDelta.successfulRegions > 0
      ? compileDelta.decodedX86Instructions / compileDelta.successfulRegions
      : null;
    result.push({
      startPhase: startName,
      endPhase: endName,
      shape,
      inclusive,
      available: true,
      wallMs: Math.round(after.atMs - before.atMs),
      compile: compileDelta,
      backend: delta(before.backend, after.backend, backendKeys),
      backendStatsWordDeltas: rawStatsDelta(before.backend, after.backend),
    });
  }
  return result;
}

function anonymousWritableExecutableMappings(maps) {
  const unique = new Map();
  for (const processMap of maps ?? []) {
    for (const mapping of processMap.mappings ?? []) {
      const permissions = mapping.permissions ?? '';
      const path = mapping.path ?? '[anonymous]';
      if (!permissions.includes('w') || !permissions.includes('x') ||
          (path !== '[anonymous]' && path !== '')) continue;
      const key = [processMap.process, mapping.start, mapping.end, permissions].join('|');
      unique.set(key, {
        process: processMap.process,
        pid: processMap.pid,
        start: mapping.start,
        end: mapping.end,
        permissions,
        path,
      });
    }
  }
  return [...unique.values()];
}

function phaseByName(telemetry, name) {
  return telemetry.phases.find((phase) => phase.phase === name) ?? null;
}

try {
  for (let index = 0; index < workloads.length; index++) {
    const workload = workloads[index];
    const imageRef = workload.image + ':latest';
    const expectedImageDigest = imageMap[workload.image].manifestDigest;
    const row = {
      workload: workload.name,
      diagnosticTrace: workload.diagnosticTrace ?? false,
      imageRef,
      expectedImageDigest,
      resolvedImageDigest: null,
      rc: null,
      arch: null,
      pass: false,
      guestStage: null,
      guestCleanExit: false,
      outputMarker: null,
      pcreJitObserved: null,
      wallMs: null,
      additionalOutputMatches: [],
      compilerResponses: [],
      shutdown: null,
      segments: [],
      telemetry: null,
    };
    report.runs.push(row);
    const context = await browser.newContext();
    const page = await context.newPage();
    const shutdowns = [];
    let shutdownResolve;
    const shutdownEvent = new Promise((resolve) => { shutdownResolve = resolve; });
    page.on('console', (message) => {
      const value = message.text();
      if (!value.startsWith('Image shutdown ')) return;
      try {
        const shutdown = JSON.parse(value.slice(15));
        shutdowns.push(shutdown);
        shutdownResolve(shutdown);
      } catch {}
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
        [
          "import { createLinkedMemo } from './linked-memo.mjs';",
          "import { createLinkedMemo } from './linked-memo.mjs';\nimport { installAppBottleneckObserver, wrapAppBottleneckImports, observeAppBottleneckOutput, finishAppBottleneckTelemetry } from './app-bottleneck-instrument.mjs';",
        ],
        ['let vm;', 'installAppBottleneckObserver();\nlet vm;'],
        [
          'const raw = { ...imports.wafex };',
          'const raw = { ...imports.wafex };\n        wrapAppBottleneckImports(imports, raw);',
        ],
        ["send('output', part);", "observeAppBottleneckOutput(part);\n        send('output', part);"],
        [
          'const { code } = await vm.exited;\n    await vm.close();',
          'const { code } = await vm.exited;\n    const telemetry = finishAppBottleneckTelemetry();\n    await vm.close();',
        ],
        ['const reuse = {\n      calls,', 'const reuse = {\n      telemetry,\n      calls,'],
      ];
      let instrumentedWorker = originalWorker;
      for (const [from, to] of replacements) {
        assert.ok(instrumentedWorker.includes(from), 'worker instrumentation anchor: ' + from.slice(0, 48));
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

      const script = 'set -u\ntest "$(uname -m)" = x86_64\necho "C3_ARCH=$(uname -m)"\n' + workload.command + '\n';
      const encoded = Buffer.from(script, 'utf8').toString('base64');
      const scriptPath = '/tmp/c3-app-bottleneck-' + workload.name + '.b64';
      let stageSequence = 0;
      async function sendLine(command) {
        const marker = 'C3_STAGE_OK_' + workload.name + '_' + stageSequence++;
        const offset = await page.evaluate(() => window.serial.length);
        await page.locator('.xterm-helper-textarea').focus();
        await page.keyboard.insertText(command + " && printf '\\n" + marker + "\\n'");
        await page.keyboard.press('Enter');
        await page.waitForFunction(
          (value) => window.serial.slice(value.offset).split('\n').some((line) =>
            line.replaceAll('\r', '') === value.marker) || document.querySelector('#stage[data-mode=error]'),
          { offset, marker },
          { timeout: 90000, polling: 50 },
        );
      }
      await sendLine(': > ' + scriptPath);
      for (const chunk of encoded.match(/.{1,600}/g) ?? [])
        await sendLine("printf '%s' '" + chunk + "' >> " + scriptPath);
      const outputOffset = await page.evaluate(() => window.serial.length);
      const doneMarker = 'C3_APP_DONE_' + workload.name + '_';
      // Avoid embedding a complete phase marker in the terminal-echoed command.
      // Otherwise a wrapped input line can be mistaken for guest output by the observer.
      const runCommand = "printf 'C3_PHASE|runner|command_%s\\n' begin; base64 -d '" + scriptPath +
        "' >/tmp/c3-app-bottleneck.sh && /bin/sh /tmp/c3-app-bottleneck.sh; rc=$?; printf '\\n" +
        doneMarker + "%s\\n' \"$rc\"; printf 'C3_PHASE|runner|command_%s\\n' complete";
      const startedAt = await page.evaluate(() => performance.now());
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.insertText(runCommand);
      await page.keyboard.press('Enter');
      await page.waitForFunction(
        (value) => {
          const visible = window.serial.slice(value.offset).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replaceAll('\r', '');
          return visible.split('\n').some((line) => {
            const candidate = line.trim();
            return candidate.startsWith(value.marker) && /^\d+$/.test(candidate.slice(value.marker.length));
          }) || document.querySelector('#stage[data-mode=error]');
        },
        { marker: doneMarker, offset: outputOffset },
        { timeout: 900000, polling: 50 },
      );
      const finishedAt = await page.evaluate(() => performance.now());
      const serial = await page.evaluate(() => window.serial);
      const normalized = serial.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replaceAll('\r', '');
      const doneLine = normalized.split('\n').map((line) => line.trim()).find((line) => line.startsWith(doneMarker));
      const rcText = doneLine?.slice(doneMarker.length) ?? '';
      row.rc = /^\d+$/.test(rcText) ? Number(rcText) : null;
      row.arch = normalized.match(/^C3_ARCH=(\S+)$/m)?.[1] ?? null;
      row.outputMarker = normalized.match(workload.expected)?.[0] ?? null;
      row.pcreJitObserved = normalized.match(/^C3_PCRE_JIT[=|]([01])$/m)?.[1] ?? null;
      row.gccVersion = normalized.match(/^C3_GCC_VERSION=(\S+)$/m)?.[1] ?? null;
      row.additionalOutputMatches = (workload.additionalExpected ?? []).map((pattern) => ({
        pattern: String(pattern),
        matched: pattern.test(normalized),
      }));
      row.wallMs = Math.round(finishedAt - startedAt);
      row.pass = row.rc === 0 && row.outputMarker !== null && row.arch === 'x86_64' &&
        (workload.expectedPcreJit === undefined || row.pcreJitObserved === workload.expectedPcreJit) &&
        (workload.expectedGccVersion === undefined || workload.expectedGccVersion.test(row.gccVersion ?? '')) &&
        row.additionalOutputMatches.every((entry) => entry.matched);

      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.insertText('exit');
      await page.keyboard.press('Enter');
      await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 90000 });
      row.guestStage = await page.locator('#stage').innerText();
      row.guestCleanExit = row.guestStage === 'Exited 0';
      await shutdownEvent;
      row.shutdown = shutdowns.at(-1) ?? null;
      row.compilerResponses = await Promise.all(row.compilerResponses);
      assert.ok(row.compilerResponses.length > 0, 'pinned compiler response observed');
      assert.ok(row.compilerResponses.every((digest) => digest === compiler), 'compiler response SHA-256');
      assert.equal(row.guestCleanExit, true, 'clean guest exit');
      assert.equal(row.shutdown?.compilerClosed, true, 'compiler closed');
      assert.equal(row.shutdown?.active, 0, 'zero active slots');
      assert.ok(row.shutdown?.installed > 0, 'slots were installed');
      assert.equal(row.shutdown?.installed, row.shutdown?.released, 'balanced slot releases');
      assert.equal(row.shutdown?.id, row.resolvedImageDigest, 'shutdown image identity');
      assert.ok(row.pass, workload.name + ' exact output and rc=' + row.rc);
      assert.ok(row.wallMs > 0, 'same-run workload wall time');

      const telemetry = row.shutdown?.reuse?.telemetry;
      assert.equal(telemetry?.backendAvailable, true, 'worker-side backend observer');
      assert.equal(telemetry?.observer?.realm, 'worker', 'observer runs in the actual Wasys worker');
      assert.equal(telemetry?.inputFingerprinting, false, 'compile-byte hashing omitted');
      assert.equal(telemetry?.memoryFallbackCounterAvailable, false, 'fallback counter limitation stated');
      assert.equal(telemetry?.invalidationReasonCountsAvailable, false, 'invalidation reason counter availability recorded');
      assert.equal(telemetry?.backend?.rawStatsWords?.length, 32, 'full backend stats vector retained');
      assert.ok(telemetry?.phases?.length > 0, 'phase snapshots captured');
      assert.equal(telemetry?.decodedCountUnavailable, 0, 'decoded instruction counts available');
      if (row.diagnosticTrace) assert.ok(telemetry?.syscallTraceRows?.length > 0, 'syscall traces captured');
      row.telemetry = telemetry;
      row.segments = summarizeSegments(workload, telemetry);
      const inclusivePhase = row.segments.find((segment) => segment.inclusive);
      if (inclusivePhase) {
        const detailedWallMs = row.segments.filter((segment) => !segment.inclusive)
          .reduce((sum, segment) => sum + segment.wallMs, 0);
        row.phaseAccounting = {
          workloadWallMs: row.wallMs,
          inclusiveCounterWallMs: inclusivePhase.wallMs,
          detailedPhaseWallMs: detailedWallMs,
          unassignedWallMs: row.wallMs - detailedWallMs,
          note: 'Detailed intervals are non-overlapping; inclusive interval covers the full worker command and overlaps them.',
        };
      }
      row.anonymousWritableExecutableMappings = anonymousWritableExecutableMappings(telemetry.maps);
      const begin = phaseByName(telemetry, 'runner_command_begin');
      const complete = phaseByName(telemetry, 'runner_command_complete');
      assert.ok(begin && complete, 'workload boundary counters available');
      row.workloadCounters = {
        compileCalls: complete.compileCalls - begin.compileCalls,
        successfulRegions: complete.successfulRegions - begin.successfulRegions,
        decodedX86Instructions: complete.decodedX86Instructions - begin.decodedX86Instructions,
        totalFrontendDecodes: complete.decodedX86Instructions - begin.decodedX86Instructions,
        uniqueCompilePcCount: complete.workloadUniqueCompilePcCount - begin.workloadUniqueCompilePcCount,
        limitOneCompileCalls: complete.limitOneCompileCalls - begin.limitOneCompileCalls,
        instructionLimitCounts: Object.fromEntries(Object.entries(complete.instructionLimitCounts).map(([limit, count]) =>
          [limit, count - (begin.instructionLimitCounts[limit] ?? 0)])),
        backend: delta(begin.backend, complete.backend, [
          'dispatcherEntries', 'directTailHits', 'tailResolveCalls', 'tailResolveHits', 'tailResolveMisses',
          'backendCompiles', 'evictions', 'invalidations', 'guestFaultStops',
        ]),
        backendStatsWordDeltas: rawStatsDelta(begin.backend, complete.backend),
      };
      row.workloadCounters.averageDecodedInstructionsPerRegion = row.workloadCounters.successfulRegions > 0
        ? row.workloadCounters.decodedX86Instructions / row.workloadCounters.successfulRegions
        : null;
      row.workloadCounters.limitOnePct = row.workloadCounters.compileCalls > 0
        ? 100 * row.workloadCounters.limitOneCompileCalls / row.workloadCounters.compileCalls
        : 0;
      row.workloadCounters.preRALowerCalls = telemetry.preRALowerCalls;
      row.workloadCounters.preRALowerCallsEvidence = telemetry.preRALowerCallsEvidence;
      row.workloadCounters.moduleSlotInstalls = row.shutdown.installed;
      row.mapsObserved = telemetry.maps;
      row.syscallTraceRows = telemetry.syscallTraceRows;
      row.slotClosure = {
        guestCleanExit: row.guestCleanExit,
        installed: row.shutdown.installed,
        released: row.shutdown.released,
        active: row.shutdown.active,
        compilerClosed: row.shutdown.compilerClosed,
      };
      console.log('C3_APP_BOTTLENECK_RESULT ' + JSON.stringify({
        workload: row.workload,
        rc: row.rc,
        outputMarker: row.outputMarker,
        wallMs: row.wallMs,
        pcreJitObserved: row.pcreJitObserved,
        gccVersion: row.gccVersion,
        workloadCounters: row.workloadCounters,
        anonymousWritableExecutableMappings: row.anonymousWritableExecutableMappings,
        slotClosure: row.slotClosure,
      }));
      await writeFile(join(outputDir, workload.name + '.log'), serial);
    } catch (error) {
      row.error = String(error?.message ?? error).slice(0, 800);
      row.stage = await page.locator('#stage').innerText().catch(() => null);
      row.bootLog = await page.locator('#boot-log').innerText().catch(() => '');
      row.serialTail = (await page.evaluate(() => window.serial).catch(() => '')).slice(-20000);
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
      await writeFile(join(outputDir, workload.name + '.log'), await page.evaluate(() => window.serial).catch(() => row.serialTail ?? ''));
      console.error('C3_APP_BOTTLENECK_FAILED ' + workload.name + ' ' + row.error);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}

await writeFile(join(outputDir, 'results.json'), JSON.stringify(report, null, 2) + '\n');
if (report.runs.length !== workloads.length || report.runs.some((row) =>
  !row.pass || !row.guestCleanExit || row.shutdown?.active !== 0 ||
  row.shutdown?.installed !== row.shutdown?.released || row.shutdown?.compilerClosed !== true))
  process.exitCode = 1;
