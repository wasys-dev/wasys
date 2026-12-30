// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {hasRequiredGuestMarkers, isExactCleanHalt} from './shutdown-oracle.mjs';

const [manifestPath, profileId] = process.argv.slice(2);
assert.ok(manifestPath && profileId, 'usage: boot-once.mjs manifest.json profile-id');
const entry = process.env.C3_UNKERNEL_NODE_ENTRY;
assert.ok(entry, 'C3_UNKERNEL_NODE_ENTRY must point into the pinned upstream checkout');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const profile = manifest.profiles.find((candidate) => candidate.id === profileId);
assert.ok(profile, `profile missing from manifest: ${profileId}`);
const {createKernel} = await import(pathToFileURL(entry).href);
assert.equal(typeof createKernel, 'function', 'pinned upstream createKernel API missing');

const serialChunks = [];
const hostLog = [];
const decoder = new TextDecoder();
const vm = await createKernel({
  kernel: profile.kernel.path,
  initrd: manifest.rootfs.path,
  cmdline: 'console=hvc0 rdinit=/init',
  memoryMiB: 1024,
  cpus: profile.cpus,
  worker: profile.worker,
  net: false,
  vsock: false,
  log: (message) => hostLog.push(String(message)),
  onOutput: (bytes) => serialChunks.push(decoder.decode(bytes, {stream: true})),
});

const exit = await vm.exited;
serialChunks.push(decoder.decode());
const serial = serialChunks.join('').replaceAll('\r', '');
const stats = vm.stats();
const jitSummary = (jit) => jit ? {
  requested: jit.requested,
  enabled: jit.enabled,
  compiled: jit.compiled,
  live: jit.live,
  freed: jit.freed,
  failed: jit.failed,
} : null;

assert.equal(isExactCleanHalt(exit), true,
  `guest did not halt cleanly with the upstream halt tuple: ${JSON.stringify(exit)}`);
assert.match(serial, /^C3_ENV arch=x86_64 alpine=3\.21\.3$/m);
assert.match(serial, /^C3_APP_RESULT=PASS$/m);
assert.match(serial, /^C3_GUEST_POWERDOWN$/m);
assert.doesNotMatch(serial, /^C3_(?:SETUP|PY|NPM|NODE)_FAIL/m);

const pythonLines = serial.match(/^C3_PY_OK .*$/gm) ?? [];
const npmLines = serial.match(/^C3_NPM_OK .*$/gm) ?? [];
const nodeLines = serial.match(/^C3_NODE_OK .*$/gm) ?? [];
assert.equal(pythonLines.length, 2, 'expected one cold and one warm Python marker');
assert.equal(npmLines.length, 2, 'expected one cold and one warm npm marker');
assert.equal(nodeLines.length, 2, 'expected one cold and one warm Node marker');
for (const phase of ['cold', 'warm']) {
  assert.ok(pythonLines.some((line) => line.includes(`phase=${phase} `)), `missing Python ${phase}`);
  assert.ok(npmLines.some((line) => line.includes(`phase=${phase} `)), `missing npm ${phase}`);
  assert.ok(nodeLines.some((line) => line.includes(`phase=${phase} `)), `missing Node ${phase}`);
}
for (const line of [...pythonLines, ...nodeLines]) assert.match(line, /sum=49995000 .*sha256=verified/);
const npmVersions = npmLines.map((line) => line.match(/version=([^\s]+)/)?.[1]);
assert.ok(npmVersions.every((version) => version && /^\d+\.\d+\.\d+/.test(version)));
assert.equal(npmVersions[0], npmVersions[1], 'npm version changed between phases');
const guestMarkers = {
  identity: 'C3_ENV arch=x86_64 alpine=3.21.3',
  python: pythonLines,
  npm: npmLines,
  node: nodeLines,
  result: 'C3_APP_RESULT=PASS',
  powerdown: 'C3_GUEST_POWERDOWN',
};
assert.equal(hasRequiredGuestMarkers(guestMarkers), true,
  'guest powerdown and cold/warm Python, npm, and Node markers are required');

process.stdout.write(`${JSON.stringify({
  profile: profile.id,
  label: profile.label,
  exit: {code: exit.code, reason: exit.reason, kind: exit.kind},
  workerMode: profile.worker ? 'upstream worker thread' : 'inline single CPU',
  guestPoweroffMarkerObserved: true,
  guestMarkers,
  hostLog,
  upstreamStats: {
    jit: jitSummary(stats.jit),
    jitCpus: (stats.jitCpus ?? []).map(jitSummary),
    switches: stats.switches,
    idles: stats.idles,
    yields: stats.yields,
  },
  wasysExternalSlots: {applicable: false, reason: 'this upstream-only runner loads no Wafex/FEX runtime'},
  serial,
})}\n`);
