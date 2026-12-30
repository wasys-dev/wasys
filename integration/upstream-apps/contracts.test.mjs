// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {hasRequiredGuestMarkers, isExactCleanHalt} from './shutdown-oracle.mjs';

const dir = new URL('.', import.meta.url);
const schema = JSON.parse(await readFile(new URL('manifest.schema.json', dir), 'utf8'));
const python = await readFile(new URL('guest/python-workload.py', dir), 'utf8');
const node = await readFile(new URL('guest/node-workload.mjs', dir), 'utf8');
const guestInit = await readFile(new URL('guest/init', dir), 'utf8');
const runner = await readFile(new URL('run.mjs', dir), 'utf8');
const boot = await readFile(new URL('boot-once.mjs', dir), 'utf8');
const workflow = await readFile(new URL('../../.github/workflows/upstream-apps.yml', dir), 'utf8');

const goodMarkers = () => ({
  identity: 'C3_ENV arch=x86_64 alpine=3.21.3',
  python: [
    'C3_PY_OK phase=cold version=3.13 arch=x86_64 sum=49995000 sha256=verified',
    'C3_PY_OK phase=warm version=3.13 arch=x86_64 sum=49995000 sha256=verified',
  ],
  npm: ['C3_NPM_OK phase=cold version=10.0.0', 'C3_NPM_OK phase=warm version=10.0.0'],
  node: [
    'C3_NODE_OK phase=cold version=v22 arch=x64 sum=49995000 sha256=verified',
    'C3_NODE_OK phase=warm version=v22 arch=x64 sum=49995000 sha256=verified',
  ],
  result: 'C3_APP_RESULT=PASS',
  powerdown: 'C3_GUEST_POWERDOWN',
});

test('manifest keeps external coverage separate from stock comparison', () => {
  assert.equal(schema.properties.schemaVersion.const, 2);
  assert.deepEqual(schema.properties.mode.enum, ['external-coverage', 'stock-comparison']);
  assert.deepEqual(schema.properties.shutdownOracle.const, {
    exit: {code: 0, kind: 'halt', reason: 'halt'},
    guestPowerdownMarker: 'C3_GUEST_POWERDOWN',
    requiredAppPhases: ['cold', 'warm'],
  });
  assert.equal(schema.properties.target.properties.repository.const, 'pithings/unkernel');
  assert.equal(schema.properties.target.properties.commit.const,
    '3aa13b15fb25da369d3ce861cd1b6f6ae491624d');
  assert.equal(schema.properties.target.properties.abi.const, 9);
  assert.equal(schema.properties.target.properties.config.const, 'CONFIG_WASM_X86=y');
  assert.equal(schema.properties.target.properties.guestArch.const, 'x86_64');
  assert.equal(schema.properties.target.properties.guardEnabled.const, false);
  assert.equal(schema.properties.target.properties.thunkEnabled.const, false);
  assert.equal(schema.$defs.up64Profile.allOf[1].properties.id.const, 'up64');
  assert.equal(schema.$defs.up32Profile.allOf[1].properties.id.const, 'up32');
  assert.equal(schema.$defs.smp32Profile.allOf[1].properties.id.const, 'smp32');
  assert.equal(schema.$defs.stockProfile.allOf[1].properties.id.const, 'stock');
  assert.equal(schema.$defs.smp32Profile.allOf[1].properties.cpus.const, 2);
  assert.equal(schema.$defs.smp32Profile.allOf[1].properties.worker.const, true);
  assert.equal(schema.$defs.up64Profile.allOf[1].properties.archive.$ref, '#/$defs/externalArchive');
  assert.ok(schema.$defs.profileBase.required.includes('source'));
  assert.deepEqual(schema.$defs.profileSource.required, ['archive', 'kernel']);
  assert.deepEqual(schema.$defs.sourceArtifact.required,
    ['repository', 'runId', 'artifactId', 'artifactName', 'commit']);
});

test('runner pins upstream ABI, source digests, profile labels, and external-only mode', () => {
  assert.match(runner, /'external-coverage': \['up64', 'up32', 'smp32'\]/);
  assert.match(runner, /'stock-comparison': \['stock', 'up64', 'up32', 'smp32'\]/);
  assert.match(runner, /3aa13b15fb25da369d3ce861cd1b6f6ae491624d/);
  assert.match(runner, /verifySource\(profile\.source\.archive/);
  assert.match(runner, /verifySource\(profile\.source\.kernel/);
  assert.match(runner, /verifySource\(manifest\.rootfs\.source/);
  assert.match(runner, /verifySource\(manifest\.rootfs\.producedBy/);
  assert.ok(runner.includes("source.artifactName.includes(':')"));
});

test('guest Python and Node workloads enforce x86-64 deterministic cold and warm checks', () => {
  for (const source of [python, node]) {
    assert.match(source, /cold/);
    assert.match(source, /warm/);
    assert.match(source, /49995000/);
    assert.match(source, /e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855/);
    assert.match(source, /roundtrip/);
  }
  assert.match(python, /platform\.machine\(\) == "x86_64"/);
  assert.match(node, /process\.arch, 'x64'/);
  assert.match(node, /fixture-module\.mjs/);
  assert.match(guestInit, /\/usr\/bin\/python3/);
  assert.match(guestInit, /\/usr\/bin\/npm -v/);
  assert.match(guestInit, /\/usr\/bin\/node/);
});

test('guest init validates dev nodes and reads mtab only after proc is mounted', () => {
  assert.ok(guestInit.indexOf('mount -t proc proc /proc') < guestInit.indexOf('cat /etc/mtab'));
  assert.match(guestInit, /\[ ! -c \/dev\/console \]/);
  assert.match(guestInit, /\[ ! -c \/dev\/null \]/);
  assert.match(guestInit, /C3_GUEST_POWERDOWN/);
  assert.match(guestInit, /poweroff -f/);
  assert.doesNotMatch(workflow, /proc\/mounts/);
  assert.match(workflow, /--add-dev-console/);
  assert.match(workflow, /artifact-ids: 18229024819/);
  assert.match(workflow, /f95aa203c72b21c4af332d4f66c79f3ec852d3ca/);
  assert.doesNotMatch(workflow, /--require \/dev\//);
  assert.doesNotMatch(workflow, /--require \/opt\/c3-upstream-apps/);
});

test('upstream halt oracle accepts only the exact halt tuple', () => {
  assert.equal(isExactCleanHalt({code: 0, kind: 'halt', reason: 'halt'}), true);
  assert.equal(isExactCleanHalt({code: 0, kind: 'exit', reason: 'halt'}), false);
  assert.equal(isExactCleanHalt({code: 0, kind: 'halt', reason: 'power off'}), false);
  assert.equal(isExactCleanHalt({code: 1, kind: 'halt', reason: 'halt'}), false);
  assert.equal(isExactCleanHalt({code: 0, reason: 'halt'}), false);
});

test('shutdown oracle rejects missing powerdown and missing cold or warm app markers', () => {
  assert.equal(hasRequiredGuestMarkers(goodMarkers()), true);
  const noPowerdown = goodMarkers();
  noPowerdown.powerdown = undefined;
  assert.equal(hasRequiredGuestMarkers(noPowerdown), false);
  const noPythonWarm = goodMarkers();
  noPythonWarm.python = noPythonWarm.python.filter((line) => !line.includes('phase=warm'));
  assert.equal(hasRequiredGuestMarkers(noPythonWarm), false);
  const noNpmCold = goodMarkers();
  noNpmCold.npm = noNpmCold.npm.filter((line) => !line.includes('phase=cold'));
  assert.equal(hasRequiredGuestMarkers(noNpmCold), false);
  const noNodeWarm = goodMarkers();
  noNodeWarm.node = noNodeWarm.node.filter((line) => !line.includes('phase=warm'));
  assert.equal(hasRequiredGuestMarkers(noNodeWarm), false);
});

test('boot and both run acceptance checks require exact halt plus real guest markers', () => {
  assert.match(boot, /isExactCleanHalt\(exit\)/);
  assert.match(boot, /hasRequiredGuestMarkers\(guestMarkers\)/);
  assert.match(runner, /guestCleanExit: exactGuestHalt && requiredGuestMarkers/);
  assert.match(runner, /status\.code === 0 && status\.signal === null && exactGuestHalt/);
  assert.match(runner, /requiredGuestMarkers/);
  assert.doesNotMatch(runner, /power off\/i/);
});

test('workflow pins live artifacts and gates actual guest boot on explicit dispatch input', () => {
  assert.match(workflow, /live-boot:/);
  assert.match(workflow, /github\.event_name == 'workflow_dispatch' && inputs\.live_boot == true/);
  assert.match(workflow, /KWFEX_ACTIONS_READ_TOKEN/);
  assert.match(workflow, /artifact-ids: 18229420799/);
  assert.match(workflow, /artifact-ids: 18229050378/);
  assert.match(workflow, /C3_UNKERNEL_NODE_ENTRY/);
  assert.match(workflow, /prepare-live-manifest\.mjs/);
});
