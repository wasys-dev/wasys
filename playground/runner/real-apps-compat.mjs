// SPDX-License-Identifier: MIT
// Functional Alpine application sweep against the pinned Wafex preview.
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
const image = 'c3-real-apps:latest';
const ociDir = process.env.C3_OCI_DIR;
assert.ok(ociDir, 'ephemeral Actions-built OCI image directory');
assert.match(process.env.C3_OCI_ARCHIVE_SHA256 ?? '', /^[a-f0-9]{64}$/);
assert.match(process.env.C3_IMAGE_MANIFEST_DIGEST ?? '', /^sha256:[a-f0-9]{64}$/);
const outputDir = 'real-apps-compat-results';
await mkdir(outputDir, { recursive: true });

const scripts = {
  openssl: String.raw`set -eu
sha256=$(printf abc | openssl dgst -sha256 | awk '{print $NF}')
sha512=$(printf abc | openssl dgst -sha512 | awk '{print $NF}')
version=$(openssl version | awk '{print $2}')
test "$sha256" = ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad
test "$sha512" = ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f
printf 'C3 OpenSSL signing payload\n' >/tmp/c3-message
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out /tmp/c3-rsa.pem 2>/tmp/c3-keygen.log
openssl pkey -in /tmp/c3-rsa.pem -pubout -out /tmp/c3-rsa-public.pem
openssl dgst -sha256 -sign /tmp/c3-rsa.pem -out /tmp/c3-signature /tmp/c3-message
verified=$(openssl dgst -sha256 -verify /tmp/c3-rsa-public.pem -signature /tmp/c3-signature /tmp/c3-message)
test "$verified" = 'Verified OK'
echo "OPENSSL_OK version=$version sha256=$sha256 sha512=$sha512 rsa=verified"`,
  sqlite: String.raw`set -eu
sqlite3 /tmp/c3-app.db <<'SQL'
PRAGMA foreign_keys=ON;
CREATE TABLE departments(id INTEGER PRIMARY KEY, name TEXT NOT NULL);
INSERT INTO departments VALUES (0,'d0'),(1,'d1'),(2,'d2'),(3,'d3'),(4,'d4');
CREATE TABLE entries(id INTEGER PRIMARY KEY, dept_id INTEGER NOT NULL REFERENCES departments(id), amount INTEGER NOT NULL);
WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<500)
INSERT INTO entries SELECT x, x%5, x*3 FROM seq;
CREATE INDEX entries_dept_amount ON entries(dept_id, amount);
SQL
aggregate=$(sqlite3 -batch -noheader /tmp/c3-app.db "SELECT count(*)||'|'||sum(amount) FROM entries;")
test "$aggregate" = '500|375750'
groups=$(sqlite3 -batch -noheader /tmp/c3-app.db "SELECT d.id||':'||count(e.id)||':'||sum(e.amount) FROM departments d JOIN entries e ON e.dept_id=d.id GROUP BY d.id ORDER BY d.id;")
expected=$(printf '0:100:75750\n1:100:74550\n2:100:74850\n3:100:75150\n4:100:75450')
test "$groups" = "$expected"
sqlite3 -batch -noheader /tmp/c3-app.db 'BEGIN; INSERT INTO entries VALUES(501,0,1503); ROLLBACK;'
test "$(sqlite3 -batch -noheader /tmp/c3-app.db 'SELECT count(*) FROM entries;')" = 500
integrity=$(sqlite3 -batch -noheader /tmp/c3-app.db 'PRAGMA integrity_check;')
test "$integrity" = ok
version=$(sqlite3 --version | awk '{print $1}')
echo "SQLITE_OK version=$version rows=500 sum=375750 groups=5 rollback=ok integrity=$integrity"`,
  git: String.raw`set -eu
mkdir -p /tmp/c3-git && cd /tmp/c3-git
git init -q
git config user.name 'C3 CI'
git config user.email c3-ci@example.invalid
printf 'alpha\n' > data.txt
git add data.txt
git commit -qm 'initial record'
printf 'beta\n' >> data.txt
git diff --check
git add data.txt
git commit -qm 'append second record'
test "$(git rev-list --count HEAD)" = 2
test "$(git log -2 --format=%s | tr '\n' '|')" = 'append second record|initial record|'
git diff HEAD^ HEAD -- data.txt | grep -q '^+beta$'
git gc --prune=now >/tmp/c3-gc.log 2>&1
git fsck --full --no-reflogs >/tmp/c3-fsck.log 2>&1
test ! -s /tmp/c3-fsck.log
version=$(git --version | awk '{print $3}')
echo "GIT_OK version=$version commits=2 diff=verified gc=ok fsck=ok"`,
  ruby: String.raw`set -eu
ruby - <<'RUBY'
require 'json'
require 'zlib'
require 'openssl'
require 'digest'
require 'ripper'
require 'thread'
raise 'sha256' unless Digest::SHA256.hexdigest('abc') == 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
hmac = OpenSSL::HMAC.hexdigest('SHA256', "\x0b".b * 20, 'Hi There')
raise 'hmac' unless hmac == 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7'
payload = 'Ruby OpenSSL GCM roundtrip payload'
key = 'k' * 32
iv = 'i' * 12
enc = OpenSSL::Cipher.new('aes-256-gcm')
enc.encrypt
enc.key = key
enc.iv = iv
ciphertext = enc.update(payload) + enc.final
tag = enc.auth_tag
dec = OpenSSL::Cipher.new('aes-256-gcm')
dec.decrypt
dec.key = key
dec.iv = iv
dec.auth_tag = tag
raise 'gcm' unless dec.update(ciphertext) + dec.final == payload
json = JSON.generate({'items' => [1, 2, 3], 'ok' => true})
raise 'json' unless JSON.parse(json) == {'items' => [1, 2, 3], 'ok' => true}
compressed = Zlib::Deflate.deflate(payload * 20)
raise 'zlib' unless Zlib::Inflate.inflate(compressed) == payload * 20
raise 'ripper' unless Ripper.sexp("answer = 42\n")
thread_sum = 4.times.map { |n| Thread.new { (n * 1000...((n + 1) * 1000)).sum } }.map(&:value).sum
raise 'threads' unless thread_sum == 7_998_000
fiber = Fiber.new { Fiber.yield(:ready); :done }
raise 'fiber yield' unless fiber.resume == :ready
raise 'fiber result' unless fiber.resume == :done
puts "RUBY_OK version=#{RUBY_VERSION} sha256=verified hmac=verified gcm=roundtrip json=roundtrip zlib=roundtrip thread=#{thread_sum} fiber=done ripper=ok"
RUBY`,
  perl: String.raw`set -eu
perl -MDigest::SHA=sha256_hex -e '
use integer;
my $sum = 0;
$sum += $_ * $_ for 0 .. 99999;
my $sha = sha256_hex("abc");
die "wrong result\n" unless $sum == 333328333350000 && $sha eq "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
printf "PERL_OK version=%s sum=%d sha256=verified\n", $^V, $sum;
'`,
  redis: String.raw`set -eu
redis-server --daemonize yes --port 6379 --bind 127.0.0.1 --dir /tmp --dbfilename c3-redis.rdb --save '' --appendonly no --pidfile /tmp/c3-redis.pid --logfile /tmp/c3-redis.log
trap 'redis-cli shutdown nosave >/dev/null 2>&1 || true' EXIT
sleep 1
ping=$(redis-cli ping 2>/tmp/c3-redis-cli.err || true)
if [ "$ping" != PONG ]; then cat /tmp/c3-redis.log /tmp/c3-redis-cli.err; exit 1; fi
redis-cli set c3:key value >/dev/null
test "$(redis-cli get c3:key)" = value
redis-cli mset c3:a 10 c3:b 20 c3:c 30 >/dev/null
mvalues=$(redis-cli mget c3:a c3:b c3:c | tr '\n' '|')
test "$mvalues" = '10|20|30|'
test "$(redis-cli incr c3:counter)" = 1
test "$(redis-cli incr c3:counter)" = 2
redis-cli save >/dev/null
test -s /tmp/c3-redis.rdb
version=$(redis-server --version | awk '{sub(/^v=/, "", $3); print $3}')
redis-cli shutdown nosave >/dev/null
echo "REDIS_OK version=$version setget=verified mset=verified incr=2 save=verified"`,
};

const expectedMarkers = {
  openssl: /^OPENSSL_OK version=\S+ sha256=ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad sha512=ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f rsa=verified$/m,
  sqlite: /^SQLITE_OK version=\S+ rows=500 sum=375750 groups=5 rollback=ok integrity=ok$/m,
  git: /^GIT_OK version=\S+ commits=2 diff=verified gc=ok fsck=ok$/m,
  ruby: /^RUBY_OK version=\S+ sha256=verified hmac=verified gcm=roundtrip json=roundtrip zlib=roundtrip thread=7998000 fiber=done ripper=ok$/m,
  perl: /^PERL_OK version=\S+ sum=333328333350000 sha256=verified$/m,
  redis: /^REDIS_OK version=\S+ setget=verified mset=verified incr=2 save=verified$/m,
};

const server = (await import('../server.mjs')).serve(0, async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const match = /^\/api\/oci\/library\/c3-real-apps\/(manifests|blobs)\/([^/]+)$/.exec(url.pathname);
  if (match) {
    if (req.method !== 'GET' || req.headers['x-wasys-image'] !== '1' || url.search) {
      res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Invalid local OCI image request');
      return;
    }
    const [, kind, reference] = match;
    let file;
    let contentType;
    if (kind === 'manifests' && reference === 'latest') {
      file = join(ociDir, 'index.json');
      contentType = 'application/vnd.oci.image.index.v1+json';
    } else {
      const digest = /^sha256:([a-f0-9]{64})$/.exec(reference);
      if (!digest) {
        res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Invalid OCI digest');
        return;
      }
      file = join(ociDir, 'blobs', 'sha256', digest[1]);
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
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Missing local OCI object');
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
  imageRef: image,
  ociArchiveSha256: process.env.C3_OCI_ARCHIVE_SHA256,
  imageManifestDigest: process.env.C3_IMAGE_MANIFEST_DIGEST,
  diagnosticArm: process.env.C3_DIAG_ARM ?? null,
  settings: { instructionLimit: 64, tailChaining: true, linkedMemo: 'enabled', aslr: 'unchanged', featureOverrides: [] },
  apps: [],
};

try {
  for (const app of Object.keys(scripts)) {
    const row = { app, imageRef: image, resolvedImageDigest: null, pass: false, rc: null, arch: null, guestCleanExit: false, outputMarker: null, compilerResponses: [], shutdown: null };
    report.apps.push(row);
    const context = await browser.newContext();
    const page = await context.newPage();
    let serial = '';
    const shutdowns = [];
    const responseChecks = [];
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
    page.on('console', (message) => {
      const value = message.text();
      if (value.startsWith('Image shutdown ')) {
        try { shutdowns.push(JSON.parse(value.slice(15))); } catch {}
      }
    });
    page.on('response', (response) => {
      if (new URL(response.url()).pathname !== '/preview/' + compiler + '.wasm') return;
      responseChecks.push((async () => {
        assert.ok(response.ok(), 'pinned compiler HTTP response');
        const digest = createHash('sha256').update(await response.body()).digest('hex');
        assert.equal(digest, compiler, 'compiler response SHA-256');
        row.compilerResponses.push(digest);
      })());
    });
    try {
      await page.goto('http://127.0.0.1:' + server.address().port + '/run/', { waitUntil: 'domcontentloaded' });
      await page.fill('#name', image);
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
      assert.match(row.resolvedImageDigest ?? '', /^sha256:[a-f0-9]{64}$/, 'resolved Alpine image digest');
      assert.equal(row.resolvedImageDigest, process.env.C3_IMAGE_MANIFEST_DIGEST, 'ephemeral image manifest digest');
      const program = 'set -eu\ntest "$(uname -m)" = x86_64\necho "C3_ARCH=$(uname -m)"\n' + scripts[app];
      const encoded = Buffer.from(program, 'utf8').toString('base64');
      const base64Path = `/tmp/c3-${app}.b64`;
      let stageSequence = 0;
      async function sendLine(command) {
        const marker = `C3_STAGE_OK_${app}_${stageSequence++}`;
        const lineOffset = await page.evaluate(() => window.serial.length);
        await page.locator('.xterm-helper-textarea').focus();
        await page.keyboard.insertText(`${command} && printf '\\n${marker}\\n'`);
        await page.keyboard.press('Enter');
        await page.waitForFunction(
          ({ offset, marker }) => window.serial.slice(offset).split('\n').some((line) => line.replaceAll('\r', '') === marker) ||
            document.querySelector('#stage[data-mode=error]'),
          { offset: lineOffset, marker },
          { timeout: 90000, polling: 50 },
        );
      }
      await sendLine(`: > '${base64Path}'`);
      const chunks = encoded.match(/.{1,600}/g) ?? [];
      for (const chunk of chunks) await sendLine(`printf '%s' '${chunk}' >> '${base64Path}'`);
      const offset = await page.evaluate(() => window.serial.length);
      const command = `base64 -d '${base64Path}' >/tmp/c3-${app}.sh && /bin/sh /tmp/c3-${app}.sh; rc=$?; printf '\\nC3_APP_DONE:${app}:%s\\n' "$rc"`;
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.insertText(command);
      await page.keyboard.press('Enter');
      await page.waitForFunction(
        ({ app, offset }) => new RegExp('C3_APP_DONE:' + app + ':[0-9]+\\n').test(window.serial.slice(offset)) &&
          /(?:^|\n)[^\n]*[#$] /.test(window.serial.slice(offset)) ||
          document.querySelector('#stage[data-mode=error]'),
        { app, offset },
        { timeout: 720000, polling: 100 },
      );
      serial = await page.evaluate(() => window.serial);
      const normalizedSerial = serial.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replaceAll('\r', '');
      const resultLine = normalizedSerial.match(new RegExp('C3_APP_DONE:' + app + ':(\\d+)'));
      row.rc = resultLine ? Number(resultLine[1]) : null;
      row.arch = normalizedSerial.match(/^C3_ARCH=(\S+)$/m)?.[1] ?? null;
      const marker = normalizedSerial.match(expectedMarkers[app]);
      row.outputMarker = marker?.[0] ?? null;
      row.pass = row.rc === 0 && row.outputMarker !== null;
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.insertText('exit');
      await page.keyboard.press('Enter');
      await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 90000 });
      row.guestStage = await page.locator('#stage').innerText();
      row.guestCleanExit = row.guestStage === 'Exited 0';
      assert.equal(row.guestCleanExit, true, 'guest clean exit');
      await page.waitForTimeout(500);
      await Promise.all(responseChecks);
      row.shutdown = shutdowns.at(-1) ?? null;
      assert.equal(row.compilerResponses.length > 0, true, 'pinned preview compiler was fetched');
      assert.equal(row.shutdown?.compilerClosed, true, 'compiler closed');
      assert.equal(row.shutdown?.active, 0, 'zero active slots');
      assert.ok(row.shutdown?.installed > 0, 'slot installs observed');
      assert.equal(row.shutdown?.installed, row.shutdown?.released, 'balanced slot releases');
      assert.equal(row.shutdown?.id, row.resolvedImageDigest, 'resolved image digest in shutdown report');
      assert.equal(row.arch, 'x86_64', 'x86-64 Alpine guest');
      assert.equal(row.pass, true, `${app} workload output and exit`);
      console.log('REAL_APP_RESULT', JSON.stringify(row));
    } catch (error) {
      row.error = String(error?.message ?? error).slice(0, 600);
      row.stage = await page.locator('#stage').innerText().catch(() => null);
      row.bootLog = await page.locator('#boot-log').innerText().catch(() => '');
      row.digestTitle = await page.locator('#digest').getAttribute('title').catch(() => null);
      row.serialTail = (await page.evaluate(() => window.serial).catch(() => serial)).slice(-12000);
      await Promise.allSettled(responseChecks);
      try {
        if (await page.locator('#stage[data-mode=on]').count()) {
          await page.locator('.xterm-helper-textarea').focus();
          await page.keyboard.insertText('exit');
          await page.keyboard.press('Enter');
          await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 90000 });
          await page.waitForTimeout(500);
          row.shutdown = shutdowns.at(-1) ?? null;
        }
      } catch (cleanupError) {
        row.cleanupError = String(cleanupError?.message ?? cleanupError).slice(0, 400);
      }
      console.error('REAL_APP_FAILED', app, row.error, JSON.stringify(row.shutdown));
    } finally {
      await writeFile(`${outputDir}/${app}.log`, await page.evaluate(() => window.serial).catch(() => serial));
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}

await writeFile(`${outputDir}/results.json`, JSON.stringify(report, null, 2) + '\n');
if (report.apps.length !== 6 || report.apps.some((row) => !row.pass)) process.exitCode = 1;
