// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {deflateSync, inflateSync} from 'node:zlib';
import {moduleProof} from './fixture-module.mjs';

const phase = process.argv[2];
assert.ok(phase === 'cold' || phase === 'warm');
assert.equal(process.arch, 'x64');
assert.equal(moduleProof, 'C3_MODULE_EXPORT_OK');
assert.equal(Array.from({length: 10_000}, (_, i) => i).reduce((a, b) => a + b, 0), 49_995_000);
assert.equal(createHash('sha256').update(Buffer.alloc(0)).digest('hex'),
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
const value = {arch: process.arch, phase, sum: 49_995_000};
assert.deepEqual(JSON.parse(JSON.stringify(value)), value);
const payload = Buffer.from('wasys upstream apps node workload');
assert.deepEqual(inflateSync(deflateSync(payload)), payload);
console.log(`C3_NODE_OK phase=${phase} version=v${process.versions.node} arch=x64 sum=49995000 sha256=verified json=roundtrip zlib=roundtrip module=verified`);
