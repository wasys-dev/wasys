// SPDX-License-Identifier: MIT
import { chromium } from 'playwright-core';
import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { appendFile, readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import registry from '../registry.mjs';

const app = process.argv[2];
const images = {
  alpine: 'alpine:3.24',
  debian: 'debian:13-slim',
  python: 'python@sha256:126f2210ebec7ff8255c04c07ffe01d28b3bbce1bad53db9eb07291d26515b42',
  postgres: 'postgres:17-alpine',
};
assert.ok(Object.hasOwn(images, app));
const hosted = process.env.PLAYGROUND_URL;
const z4PressurePc = process.env.Z4_PRESSURE_PC === '1';
const z4PressureAslr = process.env.Z4_PRESSURE_ASLR === '1';
const z4PressureDriver = process.env.Z4_PRESSURE_DRIVER === '1';
assert.ok(!(z4PressurePc && z4PressureAslr), 'select one PC pressure arm per VM');
assert.ok(!z4PressureDriver || z4PressurePc || z4PressureAslr,
  'persistent driver requires a fixed or natural PC pressure arm');
const z4Pressure = process.env.Z4_PRESSURE === '1' || z4PressurePc || z4PressureAslr;
const paired = process.env.OCI_RUNTIME_PAIRS === '1' || z4Pressure;
if (paired) assert.ok(!hosted && app === 'python');
const compareSingleStep = !hosted && !paired && process.env.COMPARE_SINGLE_STEP === '1';
const zProfiles = ['z0', 'z1', 'z2', 'z4'];
const zResults = new Map();

function counter(value, label) {
  assert.ok(Number.isSafeInteger(value) && value >= 0, 'invalid counter: ' + label);
  return value;
}

function measureZ(mode, samples, times) {
  const counts = samples.slice(0, 4).map((s) => ({
    flushAll: counter(s.backend?.flushAll, mode + '.' + s.stage + '.flushAll'),
    jitCalls: counter(s.jitCalls, mode + '.' + s.stage + '.jitCalls'),
    decodes: counter(s.decodes, mode + '.' + s.stage + '.decodes'),
    pollOverflows: counter(s.backend?.pollOverflows, mode + '.' + s.stage + '.pollOverflows'),
  }));
  for (let i = 0; i < counts.length; ++i) {
    assert.equal(counts[i].pollOverflows, 0, mode + ': poll overflow');
    if (i) for (const key of Object.keys(counts[i]))
      assert.ok(counts[i][key] >= counts[i-1][key], mode + ': counter decreased: ' + key);
  }
  for (const key of ['jitCalls', 'decodes']) {
    const exit = counter(samples[4][key], mode + '.exit.' + key);
    assert.ok(exit >= counts[3][key], mode + ': counter decreased at exit: ' + key);
  }
  const delta = Object.fromEntries(Object.keys(counts[0]).map(key => [key, counts[3][key] - counts[0][key]]));
  assert.ok(delta.jitCalls > 0, mode + ': no compiler calls');
  assert.ok(times.length === 3 && times.every(t => Number.isFinite(t) && t >= 0));
  return {mode, ...delta, medianMs:[...times].sort((a,b) => a-b)[1]};
}
// This guest-only probe does not depend on setarch being installed. It
// re-execs the same Python ELF after setting Linux ADDR_NO_RANDOMIZE, then
// verifies the flag, PID and executable mappings in the new image.
const pcPrelude = String.raw`import json, os, sys

FLAG = 0x0040000  # Linux ADDR_NO_RANDOMIZE

def unsupported(reason):
    print('Z4PC=' + json.dumps({'status': 'unsupported', 'reason': str(reason)}), flush=True)
    raise SystemExit(77)

def personality_api():
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    try:
        personality = libc.personality
        personality.argtypes = [ctypes.c_ulong]
        personality.restype = ctypes.c_int
    except AttributeError:
        if os.uname().machine != 'x86_64':
            raise OSError('unknown personality syscall number')
        syscall = libc.syscall
        syscall.restype = ctypes.c_long
        def personality(value):
            return syscall(ctypes.c_long(135), ctypes.c_ulong(value))
    def call(value):
        ctypes.set_errno(0)
        result = personality(value)
        if result == -1:
            raise OSError(ctypes.get_errno(), 'personality call failed')
        return result
    return call

api, api_error = None, None
try:
    api = personality_api()
except (OSError, AttributeError, ImportError, ValueError) as exc:
    api_error = str(exc)

def query():
    if api is None:
        return None, api_error
    try:
        return api(0xffffffff), None
    except (OSError, AttributeError, ValueError) as exc:
        return None, str(exc)

`;
const pcScript = pcPrelude + String.raw`try:
    st = os.stat('/proc/self/exe')
    identity = str(st.st_dev) + ':' + str(st.st_ino)
    if len(sys.argv) == 4:
        index, arm = sys.argv[2:4]
        if arm not in ('fixed', 'natural'):
            raise ValueError('invalid probe arm')
        before, error = query()
        if arm == 'fixed':
            if error:
                unsupported(error)
            api(before | FLAG)
            before, error = query()
            if error or before is None or not before & FLAG:
                unsupported(error or 'ADDR_NO_RANDOMIZE not set')
        # Natural mode never calls personality with a setting value.
        print('Z4PC_READY' + index + '=' + str(os.getpid()), flush=True)
        # An interactive terminal may prepend a cursor-position reply.
        # Require the indexed token sent after the host sample.
        if not sys.stdin.readline().rstrip('\r\n').endswith('GO-' + index):
            unsupported('missing host acknowledgement')
        bootstrap = 'import base64,sys,zlib;exec(zlib.decompress(base64.b64decode(sys.argv[1])))'
        os.execve(sys.executable, [sys.executable, '-c', bootstrap, sys.argv[1], 'after',
                  identity, index, arm, '' if before is None else str(before), error or ''], os.environ)
        unsupported('execve returned')
    if len(sys.argv) != 8 or sys.argv[2] != 'after' or sys.argv[5] not in ('fixed', 'natural'):
        raise ValueError('invalid probe arguments')
    arm = sys.argv[5]
    before = int(sys.argv[6]) if sys.argv[6] else None
    flags, error = query()
    errors = [e for e in (sys.argv[7], error) if e]
    if identity != sys.argv[3]:
        unsupported('ELF identity changed across execve')
    if arm == 'fixed' and (errors or flags is None or not flags & FLAG):
        unsupported('ADDR_NO_RANDOMIZE unavailable after execve')
    exe = os.readlink('/proc/self/exe')
    main, libpython = [], []
    with open('/proc/self/maps', encoding='utf-8') as maps:
        for line in maps:
            fields = line.split(None, 5)
            if len(fields) != 6 or 'x' not in fields[1]:
                continue
            path = fields[5].strip()
            segment = [fields[0], fields[1], fields[2]]
            if path == exe:
                main.append(segment)
            elif os.path.basename(path).startswith('libpython') and '.so' in os.path.basename(path):
                libpython.append([path] + segment)
    if not main:
        unsupported('executable ELF mappings unavailable')
    print('Z4PC=' + json.dumps({'status': 'ok', 'arm': arm, 'pid': os.getpid(), 'ppid': os.getppid(),
          'personalityBefore': before, 'personality': flags, 'personalityErrors': errors,
          'elf': identity, 'exe': exe, 'text': main, 'libpython': libpython}, sort_keys=True), flush=True)
    print(sum(i*i for i in range(100000)), flush=True)
except (OSError, AttributeError, ImportError, ValueError) as exc:
    unsupported(exc)
`;
const pcDriverCommon = pcPrelude + String.raw`# The driver remains alive across all six children. Each child execs the
# same ELF, writes its evidence through a private pipe, and is reaped before
# the next round. The host samples only while the driver is blocked on stdin.
def identity():
    st = os.stat('/proc/self/exe')
    return str(st.st_dev) + ':' + str(st.st_ino)

def send_record(fd, record):
    with os.fdopen(fd, 'wb') as out:
        out.write(json.dumps(record, sort_keys=True).encode('utf-8'))

`;
const pcDriverChildScript = pcDriverCommon + String.raw`def child():
    arm, index, parent, expected, fd, old, old_error = sys.argv[3:10]
    fd = int(fd)
    try:
        current = identity()
        if current != expected:
            raise ValueError('ELF identity changed across execve')
        before = int(old) if old else None
        flags, error = query()
        errors = [e for e in (old_error, error) if e]
        if arm == 'fixed' and (errors or flags is None or not flags & FLAG):
            raise ValueError('ADDR_NO_RANDOMIZE unavailable after execve')
        exe = os.readlink('/proc/self/exe')
        main, libpython = [], []
        with open('/proc/self/maps', encoding='utf-8') as maps:
            for line in maps:
                fields = line.split(None, 5)
                if len(fields) != 6 or 'x' not in fields[1]:
                    continue
                path = fields[5].strip()
                segment = [fields[0], fields[1], fields[2]]
                if path == exe:
                    main.append(segment)
                elif os.path.basename(path).startswith('libpython') and '.so' in os.path.basename(path):
                    libpython.append([path] + segment)
        if not main:
            raise ValueError('executable ELF mappings unavailable')
        record = {'status': 'ok', 'arm': arm, 'index': int(index), 'pid': os.getpid(),
                  'ppid': os.getppid(), 'expectedParent': int(parent), 'elf': current,
                  'exe': exe, 'text': main, 'libpython': libpython, 'personalityBefore': before,
                  'personality': flags, 'personalityErrors': errors,
                  'value': sum(i*i for i in range(100000))}
    except (OSError, AttributeError, ImportError, ValueError) as exc:
        send_record(fd, {'status': 'unsupported', 'reason': str(exc)})
        raise SystemExit(77)
    send_record(fd, record)

try:
    if len(sys.argv) != 10 or sys.argv[2] != 'child':
        raise ValueError('invalid child arguments')
    child()
except (OSError, AttributeError, ImportError, ValueError, TypeError) as exc:
    unsupported(exc)
`;
const pcDriverChildPayload = z4PressureDriver ? deflateSync(pcDriverChildScript).toString('base64') : '';
// Keep the driver loop out of the child image to avoid parsing it on every exec.
const pcDriverScript = pcDriverCommon + '\nCHILD_PAYLOAD = ' + JSON.stringify(pcDriverChildPayload) +
  '\n' + String.raw`def ack(token):
    if not sys.stdin.readline().rstrip('\r\n').endswith(token):
        raise ValueError('missing host acknowledgement: ' + token)

def driver(arm):
    if arm not in ('fixed', 'natural'):
        raise ValueError('invalid probe arm')
    expected = identity()
    parent = os.getpid()
    before, error = query()
    if arm == 'fixed':
        if error or before is None:
            raise ValueError(error or 'personality unavailable')
        api(before | FLAG)
        before, error = query()
        if error or before is None or not before & FLAG:
            raise ValueError(error or 'ADDR_NO_RANDOMIZE not set')
    for index in range(6):
        print('Z4PD_READY' + str(index) + '=' + str(parent), flush=True)
        ack('GO-' + str(index))
        readfd, writefd = os.pipe()
        pid = os.fork()
        if pid == 0:
            try:
                os.close(readfd)
                os.set_inheritable(writefd, True)
                bootstrap = 'import base64,sys,zlib;exec(zlib.decompress(base64.b64decode(sys.argv[1])))'
                os.execve(sys.executable, [sys.executable, '-c', bootstrap, CHILD_PAYLOAD, 'child',
                          arm, str(index), str(parent), expected, str(writefd),
                          '' if before is None else str(before), error or ''], os.environ)
            except BaseException as exc:
                try:
                    send_record(writefd, {'status': 'unsupported', 'reason': 'execve: ' + str(exc)})
                finally:
                    os._exit(127)
        os.close(writefd)
        data = bytearray()
        overflow = False
        while True:
            chunk = os.read(readfd, 4096)
            if not chunk:
                break
            if len(data) + len(chunk) > 65536:
                overflow = True
            elif not overflow:
                data.extend(chunk)
        os.close(readfd)
        waited, status = os.waitpid(pid, 0)
        if overflow or not data:
            raise ValueError('missing or oversized child evidence')
        record = json.loads(data)
        if record.get('status') != 'ok':
            raise ValueError(record.get('reason', 'child failed'))
        if not os.WIFEXITED(status) or os.WEXITSTATUS(status) != 0 or waited != pid:
            raise ValueError('child was not reaped successfully')
        if (record.get('pid') != pid or record.get('ppid') != parent or
            record.get('expectedParent') != parent or record.get('elf') != expected or
            record.get('index') != index or record.get('value') != 333328333350000):
            raise ValueError('child identity or output mismatch')
        record.update({'forkPid': pid, 'waitedPid': waited, 'waitExit': os.WEXITSTATUS(status),
                       'driverPid': parent})
        print(record['value'], flush=True)
        print('Z4PD_DONE' + str(index) + '=' + json.dumps(record, sort_keys=True), flush=True)
        ack('NEXT-' + str(index))

try:
    if len(sys.argv) == 4 and sys.argv[2] == 'driver':
        driver(sys.argv[3])
    else:
        raise ValueError('invalid persistent driver arguments')
except (OSError, AttributeError, ImportError, ValueError, TypeError, NotImplementedError) as exc:
    unsupported(exc)
`;
// Compression keeps the command below the Linux tty canonical line limit.
const pcBootstrap = 'import base64,sys,zlib;exec(zlib.decompress(base64.b64decode(sys.argv[1])))';
const pcPayload = deflateSync(pcScript).toString('base64');
const pcDriverPayload = z4PressureDriver ? deflateSync(pcDriverScript).toString('base64') : null;
const pcCommand = "python3 -c '" + pcBootstrap + "' \"$pc_payload\"";
const pcDriverCommand = pcCommand + ' driver';

// Target intervals start while the wrapper or persistent driver is blocked
// before execve or fork. Driver targets include fork, exec, waitpid and output.
// Wrapper intervals include setup or driver bookkeeping. Wall times include
// host sampling handshakes and are not benchmark timings.
function pcWindows(samples, records) {
  const read = (s) => {
    assert.ok(s?.slots, 'missing PC phase slot counters');
    const { active, installed, released, fullRejects, capacity } = s.slots;
    for (const [key, value] of Object.entries({ active, installed, released, fullRejects, capacity,
      jitCalls: s.jitCalls, decodes: s.decodes, hits: s.backend?.hits, misses: s.backend?.misses,
      rebindHits: s.backend?.rebind, linkedHits: s.linkedHits }))
      counter(value, s.stage + '.' + key);
    assert.equal(installed, active + released, 'PC phase slot accounting');
    assert.ok(active <= capacity && capacity > 0, 'PC phase capacity');
    return { active, installed, released, fullRejects, capacity, jitCalls: s.jitCalls,
      decodes: s.decodes, hits: s.backend.hits, misses: s.backend.misses,
      rebindHits: s.backend.rebind, linkedHits: s.linkedHits };
  };
  const difference = (a, b) => {
    assert.equal(a.capacity, b.capacity, 'PC phase capacity changed');
    // jitCalls counts invocations of compiler.compile; rebindHits counts PFN rebind hits.
    const keys = ['installed', 'released', 'fullRejects', 'jitCalls', 'decodes', 'hits', 'misses',
      'rebindHits', 'linkedHits'];
    for (const key of keys) assert.ok(b[key] >= a[key], 'PC phase counter decreased: ' + key);
    return { ...Object.fromEntries(keys.map(key => [key, b[key] - a[key]])),
      activeBefore: a.active, activeAfter: b.active, capacity: b.capacity };
  };
  let previous = read(samples[0]);
  return records.map((r, i) => {
    const ready = read(samples.find(s => s.stage === 'pcReady' + i));
    const done = read(samples.find(s => s.stage === 'python' + i));
    const out = { pid: r.pid, wrapper: difference(previous, ready), target: difference(ready, done) };
    previous = done;
    return out;
  });
}

// A valid natural arm must show observed variation, and personality must have
// been available and unchanged across exec. A missing personality still leaves
// the measured mappings and independent counters in the output.
function assessPc(records, failure, arm) {
  if (failure) return { arm, status: 'unsupported', reason: failure.reason, records };
  assert.equal(records.length, 6, 'incomplete PC probe');
  const first = records[0], pids = new Set();
  const unsupported = reason => ({ arm, status: 'unsupported', reason, records });
  for (const r of records) {
    assert.equal(r.arm, arm, 'PC arm mismatch');
    assert.ok(Number.isSafeInteger(r.pid) && r.pid > 0 && Number.isSafeInteger(r.ppid) && r.ppid > 0,
      'invalid guest PID');
    assert.ok(typeof r.elf === 'string' && r.elf && Array.isArray(r.text) && r.text.length,
      'missing ELF identity or text mappings');
    if (r.pid !== r.readyPid || pids.has(r.pid)) return unsupported('PID changed or was reused');
    pids.add(r.pid);
    if (r.ppid !== first.ppid) return unsupported('shell parent changed');
    if (r.elf !== first.elf || r.exe !== first.exe) return unsupported('ELF identity changed');
  }
  for (const r of records) {
    if (!Array.isArray(r.personalityErrors) || r.personalityErrors.length ||
        !Number.isSafeInteger(r.personalityBefore) || !Number.isSafeInteger(r.personality))
      return unsupported('personality unavailable; mappings and counts are observational only');
    if (r.personalityBefore !== r.personality) return unsupported('personality changed across execve');
    if (Boolean(r.personality & 0x0040000) !== (arm === 'fixed'))
      return unsupported('unexpected ADDR_NO_RANDOMIZE flag');
  }
  const mapping = r => JSON.stringify([r.text, r.libpython]);
  const varied = records.some(r => mapping(r) !== mapping(first));
  if (arm === 'fixed' && varied) return unsupported('executable mappings differ');
  if (arm === 'natural' && !varied) return unsupported('natural executable mappings did not vary');
  return { arm, status: 'verified', records };
}

const pcCountKeys = ['installed', 'released', 'fullRejects', 'jitCalls', 'decodes', 'hits',
  'misses', 'rebindHits', 'linkedHits'];
function pcRounds(windows) {
  // A round includes its wrapper/driver bookkeeping and target interval.
  // The split remains in windows; the first round also includes setup.
  const rounds = windows.map((w, i) => ({ round: i + 1, pid: w.pid,
    ...Object.fromEntries(pcCountKeys.map(k => [k, w.wrapper[k] + w.target[k]])) }));
  const rounds2to6 = rounds.length === 6 ? Object.fromEntries(pcCountKeys.map(k =>
    [k, rounds.slice(1).reduce((sum, r) => sum + r[k], 0)])) : null;
  return { rounds, rounds2to6 };
}

// Slot counters are read from the guest's slot manager before shutdown.
// Full rejects detect failed allocations between samples. A transient full
// pool with no allocation attempt is visible only if sampled at that point.
function measurePressure(row, times, freshOutputs) {
  const stages = ['shell', ...Array.from({ length: 6 }, (_, i) => 'python' + i), 'exit'];
  assert.deepEqual(row.samples.map(s => s.stage), stages, 'pressure stages');
  assert.equal(times.length, 6);
  assert.ok(times.every(t => Number.isFinite(t) && t >= 0));
  assert.deepEqual(freshOutputs, [1, 1, 1, 1, 1, 1], 'fresh Python results');
  const counts = row.samples.slice(0, 7).map(s => {
    const slots = s.slots;
    assert.ok(slots, s.stage + ': missing slot counters');
    for (const key of ['capacity', 'active', 'installed', 'released', 'installFailures',
      'staleRejects', 'fullRejects', 'badArgs']) counter(slots[key], s.stage + '.' + key);
    assert.ok(slots.capacity > 0 && slots.active <= slots.capacity, s.stage + ': invalid capacity');
    assert.equal(slots.installed, slots.active + slots.released, s.stage + ': slot accounting');
    assert.equal(slots.badArgs, 0, s.stage + ': invalid slot arguments');
    return { stage: s.stage, ...slots, jitCalls: counter(s.jitCalls, s.stage + '.jitCalls'),
      cacheHits: counter(s.backend?.hits, s.stage + '.cacheHits'),
      cacheMisses: counter(s.backend?.misses, s.stage + '.cacheMisses'),
      linkedHits: counter(s.linkedHits, s.stage + '.linkedHits') };
  });
  const stagesOut = counts.map((s, i) => {
    const prev = counts[i - 1];
    if (prev) {
      assert.equal(s.capacity, prev.capacity, 'slot capacity changed');
      for (const key of ['installed', 'released', 'installFailures', 'staleRejects', 'fullRejects',
        'jitCalls', 'cacheHits', 'cacheMisses', 'linkedHits'])
        assert.ok(s[key] >= prev[key], s.stage + ': counter decreased: ' + key);
    }
    const delta = prev ? Object.fromEntries(['installed', 'released', 'fullRejects', 'jitCalls',
      'cacheHits', 'cacheMisses', 'linkedHits'].map(key => [key, s[key] - prev[key]])) : null;
    const atCapacity = s.active === s.capacity;
    return { ...s, atCapacity, saturated: atCapacity || s.fullRejects > 0,
      freshOutputs: i ? freshOutputs[i - 1] : null, delta };
  });
  const last = counts.at(-1);
  const exit = { active: row.active, installed: row.installed, released: row.released,
    compilerClosed: row.compilerClosed, code: row.code };
  assert.equal(exit.active, 0, 'pressure shutdown active slots');
  assert.equal(exit.installed, exit.released, 'pressure shutdown slot leak');
  assert.ok(exit.installed >= last.installed && exit.released >= last.released,
    'pressure shutdown counters decreased');
  assert.equal(exit.compilerClosed, true);
  assert.equal(exit.code, 0);
  return { stages: stagesOut, peakSampledActive: Math.max(...counts.map(s => s.active)),
    capacity: last.capacity, saturated: stagesOut.some(s => s.saturated),
    freshOutputs, times, shutdown: exit };
}

// Serve the actual registry worker, with an empty edge cache for local CI.
const server = hosted
  ? null
  : (await import('../server.mjs')).serve(0, async (req, res) => {
      const pull = () => registry.fetch(
        new Request('http://127.0.0.1:' + server.address().port + req.url, { headers: req.headers }),
        {},
        { waitUntil() {} },
      );
      const pinned = paired && /^\/api\/oci\/library\/python\/(?:blobs|manifests)\/sha256:([a-f0-9]{64})$/.exec(req.url);
      const file = pinned && '.oci-python/' + pinned[1];
      const verified = (buf) => createHash('sha256').update(buf).digest('hex') === pinned[1];
      if (file) {
        const bytes = await readFile(file).catch(() => null);
        if (bytes && verified(bytes)) return res.end(bytes);
      }
      let response = await pull();
      if (file && !response.ok) {
        const edge = await fetch('https://playground.wasys.dev' + req.url, {
          headers: { 'X-Wasys-Image': '1' }, redirect:'error', signal:AbortSignal.timeout(20000),
        }).catch(() => null);
        if (edge?.ok) {
          await response.body?.cancel();
          response = edge;
        } else await edge?.body?.cancel();
      }
      for (const delay of [1000, 3000]) {
        if (response.status !== 502 || res.destroyed) break;
        await response.body?.cancel();
        await new Promise((done) => setTimeout(done, delay));
        response = await pull();
      }
      if (file && response.ok) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (!verified(bytes)) return res.writeHead(502).end('Pinned image digest mismatch');
        await mkdir('.oci-python', {recursive:true});
        await writeFile(file, bytes);
        return res.end(bytes);
      }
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
  const pressureRun = z4Pressure && mode === 'z4';
  const pressurePc = (z4PressurePc || z4PressureAslr) && mode === 'z4';
  const pcArm = z4PressureAslr ? 'natural' : 'fixed';
  const pressureDriver = pressurePc && z4PressureDriver;
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.error('Browser', m.text().slice(0, 210));
  });
  page.on('requestfailed', (r) =>
    console.log('Request failed', new URL(r.url()).pathname.slice(0, 100), r.failure()?.errorText),
  );
  page.on('pageerror', (e) => console.error('PAGE', e.message));
  if (!hosted) {
    const worker = await readFile('dist/run/worker.mjs', 'utf8');
    assert.ok(worker.includes('imports.wafex = memo.imports;'));
    const control = compareSingleStep
      ? worker.replace('singleStepExactBytes: true', 'singleStepExactBytes: false')
      : worker.replace('imports.wafex = memo.imports;', 'imports.wafex = raw;');
    assert.notEqual(control, worker);
    await page.route('**/run/worker.mjs', async (route) =>
      route.fulfill({
        response: await route.fetch(),
        body: paired ? worker.replace("const profile = 'release';", "const profile = '" + mode + "';")
          : mode === 'base' ? control : worker,
      }),
    );
  }
  await page.addInitScript(() => {
    window.serial = '';
    window.events = [];
    window.shutdowns = [];
    const progress = {};
    const W = Worker;
    window.Worker = class extends W {
      constructor(...args) {
        super(...args);
        window.runtimeWorker = this;
        this.addEventListener('message', ({ data }) => {
          if (data.type === 'progress') Object.assign(progress, data.value);
          // Read the structured message directly; console text can be truncated
          // when the z2 diagnostic contains a large delta.
          if (data.type === 'done') window.shutdowns.push({ ...progress, ...data.value });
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
    async function sample(stage) {
      await page.evaluate((value) => window.runtimeWorker.postMessage({ type: 'sample', value }), stage);
    }
    if (paired) await sample(pressurePc ? 'shell-pressure-pc' : pressureRun ? 'shell-pressure' : 'shell');
    async function send(cmd) {
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.insertText(cmd);
      const t = await page.evaluate(() => performance.now());
      await page.keyboard.press('Enter');
      return t;
    }
    if (pressurePc) {
      const payload = pressureDriver ? pcDriverPayload : pcPayload;
      // BusyBox line editing truncates a long quoted argument before its
      // closing quote. Stage once in short lines with an explicit length check.
      for (let i = 0; i < payload.length; i += 512) {
        const end = Math.min(i + 512, payload.length);
        const prefix = i === 0 ? '' : '"$pc_payload"';
        await send("pc_payload=" + prefix + "'" + payload.slice(i, end) +
          "'; test \"\${#pc_payload}\" = " + end + " && echo LOADED''" + end);
        await marker('LOADED' + end, 30000);
      }
    }
    const times = [];
    const freshOutputs = [], pcRecords = [];
    let pcFailure = null;
    if (pressureDriver) {
      const offset = await page.evaluate(() => window.serial.length);
      await send(pcDriverCommand + ' ' + pcArm + "; echo PCDRIVER''DONE");
      let driverPid = null;
      async function driverLine(prefix) {
        await page.waitForFunction(({ prefix, offset }) => {
          const lines = window.serial.slice(offset).split('\n').slice(0, -1).map(s => s.trim());
          return lines.some(s => s.startsWith(prefix) || s.startsWith('Z4PC=') || s === 'PCDRIVERDONE') ||
            document.querySelector('#stage[data-mode=error]');
        }, { prefix, offset }, { timeout: 300000 });
        const lines = await page.evaluate(n => window.serial.slice(n).split('\n').slice(0, -1)
          .map(s => s.trim()), offset);
        const matches = lines.filter(s => s.startsWith(prefix));
        assert.ok(matches.length <= 1, 'repeated driver marker: ' + prefix);
        if (matches.length) return matches[0];
        const failures = lines.filter(s => s.startsWith('Z4PC='));
        assert.ok(failures.length <= 1, 'repeated driver failure');
        if (failures.length) return failures[0];
        throw Error('persistent driver stopped before ' + prefix);
      }
      async function input(token) {
        await page.evaluate(value => window.runtimeWorker.postMessage({ type:'input', value }), token + '\r');
      }
      async function failure(line) {
        if (!line.startsWith('Z4PC=')) return false;
        pcFailure = JSON.parse(line.slice(5));
        assert.equal(pcFailure.status, 'unsupported');
        await sample('pressure-unsupported');
        return true;
      }
      for (let i = 0; i < 6; ++i) {
        const ready = await driverLine('Z4PD_READY' + i + '=');
        if (await failure(ready)) break;
        const parent = Number(ready.slice(ready.indexOf('=') + 1));
        assert.ok(Number.isSafeInteger(parent) && parent > 0, 'invalid driver PID');
        if (driverPid === null) driverPid = parent;
        assert.equal(parent, driverPid, 'driver PID changed');
        await sample('pcReady' + i);
        const roundOffset = await page.evaluate(() => window.serial.length);
        const t = await page.evaluate(() => performance.now());
        await input('GO-' + i);
        const done = await driverLine('Z4PD_DONE' + i + '=');
        if (await failure(done)) break;
        times.push(Math.round((await page.evaluate(() => performance.now())) - t));
        const record = JSON.parse(done.slice(done.indexOf('=') + 1));
        assert.equal(record.status, 'ok');
        assert.equal(record.arm, pcArm);
        assert.equal(record.index, i);
        assert.equal(record.driverPid, driverPid);
        assert.equal(record.ppid, driverPid, 'child parent changed');
        assert.equal(record.expectedParent, driverPid);
        assert.ok(Number.isSafeInteger(record.pid) && record.pid > 0 && record.pid !== driverPid,
          'invalid child PID');
        assert.equal(record.pid, record.forkPid, 'fork PID mismatch');
        assert.equal(record.pid, record.waitedPid, 'waitpid mismatch');
        assert.equal(record.waitExit, 0, 'child exit failure');
        assert.equal(record.value, 333328333350000, 'child output mismatch');
        assert.ok(typeof record.elf === 'string' && record.elf && Array.isArray(record.text) &&
          record.text.length && Array.isArray(record.libpython), 'missing child ELF mappings');
        if (pcRecords.length) {
          assert.equal(record.elf, pcRecords[0].elf, 'child ELF changed');
          assert.equal(record.exe, pcRecords[0].exe, 'child executable changed');
          assert.ok(!pcRecords.some(r => r.pid === record.pid), 'child PID reused');
        }
        const lines = await page.evaluate(n => window.serial.slice(n).split('\n').map(s => s.trim()), roundOffset);
        const n = lines.filter(s => s === '333328333350000').length;
        assert.equal(n, 1, 'missing or repeated child output');
        freshOutputs.push(n);
        pcRecords.push({ ...record, readyPid: record.forkPid });
        await sample('python' + i);
        await input('NEXT-' + i);
      }
      await marker('PCDRIVERDONE', 300000);
    } else {
    for (let i = 0; i < (pressureRun ? 6 : app === 'postgres' ? 1 : 3); i++) {
      const task =
        pressurePc ? pcCommand + ' ' + i + ' ' + pcArm : app === 'postgres'
          ? 'postgres --version'
          : app === 'python'
            ? "python3 -c 'print(sum(i*i for i in range(100000)))'"
            : 'for j in 1 2 3 4 5 6 7 8 9 10; do /bin/true || { j=0; break; }; done; test "$j" = 10';
      const offset = pressureRun ? await page.evaluate(() => window.serial.length) : 0;
      const command = pressurePc ? task + "; echo PCDONE''" + i :
        task + " && echo GOOD''" + i + " || echo FAIL''" + i;
      const t = await send(command);
      let readyPid = null;
      if (pressurePc) {
        const ready = 'Z4PC_READY' + i + '=', done = 'PCDONE' + i;
        await page.waitForFunction(({ ready, done }) => window.serial.split('\n').slice(0,-1).some(line=>line.trim().startsWith(ready)) ||
          window.serial.includes(done) || document.querySelector('#stage[data-mode=error]'),
          { ready, done }, { timeout: 300000 });
        const prefix = await page.evaluate(n => window.serial.slice(n), offset);
        const line = prefix.split('\n').map(s => s.trim()).find(s => s.startsWith(ready));
        if (line) {
          readyPid = Number(line.slice(ready.length));
          assert.ok(Number.isSafeInteger(readyPid) && readyPid > 0, 'invalid ready PID');
          await sample('pcReady' + i);
          await page.evaluate(index => window.runtimeWorker.postMessage({
            type:'input', value:'GO-' + index + '\r'
          }), i);
        }
      }
      times.push(Math.round((await marker((pressurePc ? 'PCDONE' : 'GOOD') + i,
        pressureRun ? 300000 : 150000)) - t));
      if (pressureRun) {
        const output = await page.evaluate(n => window.serial.slice(n), offset);
        const lines = output.split('\n').map(line => line.trim());
        if (pressurePc) {
          const markers = lines.filter(line => line.startsWith('Z4PC='));
          assert.equal(markers.length, 1, 'missing or repeated PC probe result: ' + i);
          const record = JSON.parse(markers[0].slice(5));
          if (record.status === 'unsupported') {
            pcFailure = record;
            await sample('pressure-unsupported');
            break;
          }
          assert.equal(record.status, 'ok', 'invalid PC probe status');
          assert.ok(readyPid, 'missing PC ready acknowledgement');
          pcRecords.push({ ...record, readyPid });
        }
        const n = lines.filter(line => line === '333328333350000').length;
        freshOutputs.push(n);
        assert.equal(n, 1, 'Python round ' + i + ': missing or repeated fresh output');
      }
      if (paired) await sample('python' + i);
    }
    }
    await send('uname -m; exit');
    await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 90000 });
    const serial = await page.evaluate(() => window.serial);
    assert.match(serial, /\nx86_64\n/);
    assert.match(serial, /reboot: Power down/);
    if (app === 'postgres') assert.match(serial, /PostgreSQL\) 17\.\d+/);
    // The driver also carries the checksum in each PID/wait evidence record.
    // Count standalone stdout lines independently of that JSON copy.
    if (pressureDriver) assert.equal(serial.split('\n').filter(s => s.trim() === '333328333350000').length, 6);
    else if (app === 'python') assert.equal(serial.match(/333328333350000/g)?.length ?? 0,
      pressurePc ? pcRecords.length : pressureRun ? 6 : 3);
    assert.equal(await page.locator('#stage').innerText(), 'Exited 0');
    const result = await page.evaluate(() => window.shutdowns);
    assert.equal(result.length, 1, 'missing or repeated shutdown');
    const r = result[0];
    assert.equal(r.code, 0, 'guest did not exit cleanly');
    counter(r.received, 'received');
    if (compareSingleStep) {
      assert.equal(r.reuse.singleStep, mode === 'memo');
      assert.ok(r.reuse.bytes <= 32 * 1024 * 1024);
    }
    if (paired) {
      assert.equal(r.profile, mode);
      assert.equal(r.stock, mode === 'upstream');
      const expected = pressurePc
        ? ['shell', ...pcRecords.flatMap((_, i) => ['pcReady' + i, 'python' + i]),
          ...(pcFailure ? [...(r.samples.at(-3)?.stage === 'pcReady' + pcRecords.length
            ? ['pcReady' + pcRecords.length] : []), 'pressure-unsupported'] : []), 'exit']
        : pressureRun ? ['shell','python0','python1','python2','python3','python4','python5','exit']
          : ['shell','python0','python1','python2','exit'];
      assert.deepEqual(r.samples.map((s) => s.stage), expected);
      if (mode === 'upstream') {
        for (const s of r.samples) {
          assert.equal(s.enabled, true, 'upstream JIT disabled');
          assert.equal(s.failed, 0, 'upstream JIT failed');
          counter(s.compiled, 'upstream.compiled');
        }
        assert.ok(r.samples[3].compiled > 0, 'upstream has no compiled blocks');
      } else {
        assert.equal(r.compilerClosed, true, 'compiler not closed');
        assert.equal(r.active, 0, 'active slots at shutdown');
        assert.ok(counter(r.installed, mode + '.installed') > 0);
        assert.equal(r.released, r.installed, 'slot leak');
        assert.equal(r.reuse?.singleStep, true, mode + ': linked memo configuration');
        for (const key of ['calls','emitted','hits','hints','evicted','bytes']) counter(r.reuse[key], mode + '.memo.' + key);
        assert.ok(r.reuse.emitted > 0 && r.reuse.emitted <= r.reuse.calls &&
          (pcFailure || r.reuse.hits > 0), mode + ': linked memo inactive');
        assert.ok(r.reuse.bytes <= 32 * 1024 * 1024, mode + ': linked memo over budget');
      }
    }
    if (mode !== 'upstream')
      assert.ok(r.compilerClosed && !r.active && r.installed > 0 && r.installed === r.released);
    if (digest) {
      assert.equal(r.id, digest);
      assert.equal(r.received, 0);
    } else digest = r.id;
    if (pressureRun) {
      assert.ok(typeof r.id === 'string' && r.id.length > 0, 'missing pressure image identity');
      // A single cold VM may download its image; later arms normally reuse it.
    }
    const windows = pressurePc ? pcWindows(r.samples, pcRecords) : null;
    const pcSummary = pressurePc ? { fixture: pressureDriver ? 'persistent-driver' : 'per-run-wrapper',
      ...assessPc(pcRecords, pcFailure, pcArm),
      windows, ...pcRounds(windows) } : null;
    const pressureRow = pressurePc ? { ...r, samples: r.samples.filter(s => !s.stage.startsWith('pcReady')) } : r;
    const pressureSummary = pressureRun && !pcFailure ? measurePressure(pressureRow, times, freshOutputs) : null;
    const summary = paired && !pressureRun && zProfiles.includes(mode) ? measureZ(mode, r.samples, times) : null;
    if (paired) await appendFile('python.jsonl', JSON.stringify({ mode, shellMs, times, ...r,
      ...(pressureRun ? { pressure: pressureSummary } : {}),
      ...(pressurePc ? { pressurePc: pcSummary } : {}) }) + '\n');
    if (pcSummary) console.log('Z4_PRESSURE_PC_RESULT', JSON.stringify(pcSummary));
    if (pressureSummary) {
      console.log('Z4_PRESSURE_RESULT', JSON.stringify(pressureSummary));
      if (!pcSummary || pcSummary.status === 'verified')
        assert.equal(pressureSummary.saturated, false, 'Z4 slot pool reached capacity');
    }
    if (pcSummary) {
      if (pcSummary.status === 'unsupported') process.exitCode = 77;
    }
    if (summary) {
      zResults.set(mode, summary);
      console.log('Z_PROFILE_RESULT', JSON.stringify(summary));
      console.log('Z_ATTRIBUTION', mode, JSON.stringify(r.z2Delta));
    }
    // Keep the complete diagnostic in python.jsonl without flooding CI logs.
    const printable = JSON.stringify({ app, mode, shellMs, times, ...r }, (key, value) =>
      paired && (key === 'z2Delta' || key === 'z4PressureDelta' || key === 'z2') ? '[see python.jsonl]' : value);
    console.log('EXEC_RESULT', printable, serial.slice(-185));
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
  if (paired && z4Pressure) {
    await run('z4');
  } else if (paired) {
    const failures = [];
    const modes = ['upstream', ...zProfiles];
    if (process.env.CPU_PROFILE === 'reverse') modes.reverse();
    for (const mode of modes) {
      try {
        await run(mode);
      } catch (e) {
        console.error('FAILED', mode, e.message);
        failures.push(e);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Incomplete comparison');
    assert.equal(zResults.size, zProfiles.length, 'missing Z profile results');
    const baseline = zResults.get('z0');
    console.log('Z_PROFILE_COMPARISON', JSON.stringify(zProfiles.map(mode => {
      const r = zResults.get(mode);
      const minusZ0 = Object.fromEntries(['flushAll','jitCalls','decodes','pollOverflows','medianMs']
        .map(key => [key, r[key] - baseline[key]]));
      return {...r, minusZ0};
    })));
  } else if (hosted) {
    const r = await run('hosted');
    assert.ok(r.reuse.emitted > 0 && r.reuse.hits > 0);
  } else {
    const a = await run('base'),
      b = await run('memo');
    if (app !== 'postgres') {
      const c = await run('memo'),
        d = await run('base');
      assert.ok(b.reuse.hits > 0 && c.reuse.hits > 0);
      if (compareSingleStep) {
        console.log('SINGLE_STEP_OUTPUTS', app, JSON.stringify({
          control: [a.reuse.emitted, d.reuse.emitted],
          candidate: [b.reuse.emitted, c.reuse.emitted],
        }));
      } else assert.ok(b.reuse.emitted + c.reuse.emitted < a.reuse.emitted + d.reuse.emitted);
    }
  }
} finally {
  await chrome.close();
  server?.close();
}
