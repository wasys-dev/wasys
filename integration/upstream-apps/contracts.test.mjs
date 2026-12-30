// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

const dir = new URL('.', import.meta.url);
const schema = JSON.parse(await readFile(new URL('manifest.schema.json', dir), 'utf8'));
const python = await readFile(new URL('guest/python-workload.py', dir), 'utf8');
const node = await readFile(new URL('guest/node-workload.mjs', dir), 'utf8');
const guestInit = await readFile(new URL('guest/init', dir), 'utf8');
const runner = await readFile(new URL('run.mjs', dir), 'utf8');
const boot = await readFile(new URL('boot-once.mjs', dir), 'utf8');

test('manifest pins the upstream ABI and disabled-first baseline', () => {
  assert.equal(schema.properties.schemaVersion.const, 1);
  assert.equal(schema.properties.target.properties.repository.const, 'pithings/unkernel');
  assert.equal(schema.properties.target.properties.commit.const,
    '3aa13b15fb25da369d3ce861cd1b6f6ae491624d');
  assert.equal(schema.properties.target.properties.abi.const, 9);
  assert.equal(schema.properties.target.properties.config.const, 'CONFIG_WASM_X86=y');
  assert.equal(schema.properties.target.properties.guestArch.const, 'x86_64');
  assert.equal(schema.properties.target.properties.guardEnabled.const, false);
  assert.equal(schema.properties.target.properties.thunkEnabled.const, false);
});

test('manifest requires stock, UP, and SMP archive/kernel digests', () => {
  assert.equal(schema.properties.profiles.minItems, 3);
  assert.equal(schema.properties.profiles.maxItems, 3);
  assert.deepEqual(schema.properties.profiles.items.oneOf.map((entry) => entry.$ref), [
    '#/$defs/stockProfile', '#/$defs/upProfile', '#/$defs/smpProfile',
  ]);
  assert.equal(schema.$defs.smpProfile.allOf[1].properties.cpus.const, 2);
  assert.equal(schema.$defs.smpProfile.allOf[1].properties.worker.const, true);
  assert.equal(schema.$defs.upProfile.allOf[1].properties.cpus.const, 1);
  assert.ok(schema.$defs.profileBase.required.includes('source'));
  assert.deepEqual(schema.$defs.profileSource.required, ['archive', 'kernel']);
  assert.deepEqual(schema.$defs.sourceArtifact.required,
    ['repository', 'runId', 'artifactId', 'artifactName', 'commit']);
});

test('runner verifies source artifact provenance and forbids colon artifact names', () => {
  assert.match(runner, /verifySource\(profile\.source\.archive/);
  assert.match(runner, /verifySource\(profile\.source\.kernel/);
  assert.match(runner, /source\.artifactName\.includes\(':'\)/);
});

test('guest Python and Node workloads enforce x86-64 and deterministic checks', () => {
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

test('guest init emits a fail-closed result and explicit powerdown marker', () => {
  assert.match(guestInit, /C3_APP_RESULT=PASS/);
  assert.match(guestInit, /C3_APP_RESULT=FAIL/);
  assert.match(guestInit, /C3_GUEST_POWERDOWN/);
  assert.match(guestInit, /poweroff -f/);
});

test('shutdown report is based on API exit data and natural host-process closure', () => {
  assert.match(boot, /exit: \{code: exit\.code, reason: exit\.reason, kind: exit\.kind\}/);
  assert.doesNotMatch(boot, /kernelExitText/);
  assert.match(runner, /naturalHostProcessExit: status\.code === 0 && status\.signal === null/);
});
