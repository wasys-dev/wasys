// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {performance} from 'node:perf_hooks';

const here = path.dirname(fileURLToPath(import.meta.url));
const [manifestArg, outputArg] = process.argv.slice(2);
assert.ok(manifestArg && outputArg, 'usage: run.mjs manifest.json output-directory');
assert.ok(process.env.C3_UNKERNEL_NODE_ENTRY, 'C3_UNKERNEL_NODE_ENTRY must be set');
const manifestPath = path.resolve(manifestArg);
const manifestDir = path.dirname(manifestPath);
const outputDir = path.resolve(outputArg);
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const expectedIds = ['stock', 'kwemu_up', 'kwemu_smp'];

assert.equal(manifest.schemaVersion, 1);
assert.deepEqual(manifest.target, {
  repository: 'pithings/unkernel',
  commit: '3aa13b15fb25da369d3ce861cd1b6f6ae491624d',
  abi: 9,
  config: 'CONFIG_WASM_X86=y',
  guestArch: 'x86_64',
  guardEnabled: false,
  thunkEnabled: false,
});
assert.equal(manifest.profiles.length, 3, 'stock, KWEMU (UP), and KWEMU_SMP are required');
assert.deepEqual(manifest.profiles.map((profile) => profile.id), expectedIds,
  'profile order must run the disabled stock baseline before external archives');

const expectedProfiles = {
  stock: {label: 'stock upstream', kind: 'stock', cpus: 1, worker: false},
  kwemu_up: {label: 'KWEMU (UP)', kind: 'external', cpus: 1, worker: false},
  kwemu_smp: {label: 'KWEMU_SMP (atomics)', kind: 'external', cpus: 2, worker: true},
};
const resolveInput = (record) => path.resolve(manifestDir, record.path);
const digestFile = async (filename) => createHash('sha256').update(await readFile(filename)).digest('hex');
const verifyFile = async (record, label) => {
  assert.match(record.sha256, /^[a-f0-9]{64}$/, `${label} SHA-256 is invalid`);
  const file = resolveInput(record);
  assert.equal(await digestFile(file), record.sha256, `${label} SHA-256 mismatch`);
  return file;
};
const verifySource = (source, label) => {
  assert.ok(source && typeof source === 'object', `${label} source provenance is required`);
  assert.equal(typeof source.repository, 'string');
  assert.match(source.runId, /^[0-9]+$/, `${label} source run ID is invalid`);
  assert.match(source.artifactId, /^[0-9]+$/, `${label} source artifact ID is invalid`);
  assert.equal(typeof source.artifactName, 'string');
  assert.ok(source.artifactName.length > 0 && !source.artifactName.includes(':'),
    `${label} source artifact name is empty or contains a colon`);
  assert.match(source.commit, /^[a-f0-9]{40}$/, `${label} source commit is invalid`);
};

const rootfsPath = await verifyFile(manifest.rootfs, 'shared rootfs');
assert.ok(manifest.rootfs.provenancePath, 'Z3 loader/ISA provenance is required');
const provenancePath = path.resolve(manifestDir, manifest.rootfs.provenancePath);
const provenance = JSON.parse(await readFile(provenancePath, 'utf8'));
assert.equal(provenance.schemaVersion, 2, 'unsupported Z3 rootfs provenance schema');
assert.equal(provenance.arch, 'x86_64');
assert.equal(provenance.output.sha256, manifest.rootfs.sha256);
assert.equal(provenance.loaderProof.ok, true, 'Z3 x86_64 loader proof failed');

const runtimeManifest = structuredClone(manifest);
runtimeManifest.rootfs.path = rootfsPath;
for (const profile of runtimeManifest.profiles) {
  const expected = expectedProfiles[profile.id];
  assert.ok(expected, `unexpected profile id: ${profile.id}`);
  assert.equal(profile.label, expected.label);
  assert.equal(profile.archive.kind, expected.kind);
  assert.equal(profile.cpus, expected.cpus);
  assert.equal(profile.worker, expected.worker);
  verifySource(profile.source.archive, `${profile.id} archive`);
  verifySource(profile.source.kernel, `${profile.id} kernel`);
  profile.archive.path = await verifyFile(profile.archive, `${profile.id} archive`);
  profile.kernel.path = await verifyFile(profile.kernel, `${profile.id} kernel`);
}

await mkdir(outputDir, {recursive: true});
const runtimeManifestPath = path.join(outputDir, 'run-manifest.json');
await writeFile(runtimeManifestPath, `${JSON.stringify(runtimeManifest, null, 2)}\n`);
const rows = [];
for (const profile of runtimeManifest.profiles) {
  const start = performance.now();
  const child = spawn(process.execPath, [path.join(here, 'boot-once.mjs'), runtimeManifestPath, profile.id], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {...process.env, C3_UNKERNEL_NODE_ENTRY: process.env.C3_UNKERNEL_NODE_ENTRY},
    timeout: 240_000,
    killSignal: 'SIGTERM',
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const status = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({code, signal}));
  });
  const wallMs = Math.round(performance.now() - start);
  const row = {
    id: profile.id,
    label: profile.label,
    source: profile.source,
    archiveSha256: profile.archive.sha256,
    kernelSha256: profile.kernel.sha256,
    sharedRootfsSha256: runtimeManifest.rootfs.sha256,
    wallMs,
    process: status,
    stdout,
    stderr,
  };
  await writeFile(path.join(outputDir, `${profile.id}.host.log`), `${stdout}${stderr}`);
  const resultLine = stdout.split(/\r?\n/).find((line) => line.startsWith('{"profile":'));
  let boot = null;
  if (resultLine) {
    boot = JSON.parse(resultLine);
    row.boot = boot;
    await writeFile(path.join(outputDir, `${profile.id}.serial.log`), boot.serial);
  }
  row.shutdownOracle = {
    rc: status.code,
    signal: status.signal,
    upstreamExit: boot?.exit ?? null,
    guestCleanExit: boot?.exit.code === 0 && /power off/i.test(boot.exit.reason),
    externalSlotsApplicable: boot?.wasysExternalSlots?.applicable ?? null,
    naturalHostProcessExit: status.code === 0 && status.signal === null,
  };
  row.ok = status.code === 0 && status.signal === null && boot?.exit.code === 0 &&
    /power off/i.test(boot.exit.reason) && boot?.guestMarkers.result === 'C3_APP_RESULT=PASS' &&
    boot?.guestMarkers.powerdown === 'C3_GUEST_POWERDOWN' &&
    boot?.wasysExternalSlots?.applicable === false;
  rows.push(row);
  process.stdout.write(`${JSON.stringify({id: row.id, label: row.label, ok: row.ok, wallMs, process: status, exit: boot?.exit ?? null})}\n`);
  if (!row.ok) {
    await writeFile(path.join(outputDir, 'run-report.json'), `${JSON.stringify({manifest: runtimeManifest, rows}, null, 2)}\n`);
    process.stderr.write(`FAIL ${profile.id}: guest or host shutdown oracle did not pass\n`);
    process.exitCode = 1;
    break;
  }
}

const allPass = rows.length === 3 && rows.every((row) => row.ok);
await writeFile(path.join(outputDir, 'run-report.json'), `${JSON.stringify({
  schemaVersion: 1,
  allPass,
  target: runtimeManifest.target,
  rootfs: {sha256: runtimeManifest.rootfs.sha256, provenancePath: runtimeManifest.rootfs.provenancePath},
  rows,
}, null, 2)}\n`);
if (!allPass) process.exitCode = 1;
