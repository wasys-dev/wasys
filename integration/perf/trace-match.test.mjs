// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {compareTraces} from './trace-match.mjs';

const bytes = (...values) => Uint8Array.of(...values);
function call(pc, input, options, page = null, limit = 8, pages = 64) {
  return {args:[pc, input, limit, pages, options], page};
}
function page(base, ...values) { return {base, bytes:bytes(...values)}; }

test('counts exact, relocated and unmatched calls without returning code', () => {
  const cold = call(0x401010n, bytes(1, 2), {coldTrial:true, coldProbe:true});
  const branch = call(0x402020n, bytes(3, 4), {branchPage:true}, page(0x403000n, 9, 8));
  const jit = call(0x404030n, bytes(5), {tailChaining:true, branchPage:false});
  const actual = [
    call(0x401010n, bytes(1, 2), {coldProbe:true, coldTrial:true}),
    call(0x501010n, bytes(1, 2), {coldTrial:true, coldProbe:true}),
    call(0x401010n, bytes(1, 3), {coldTrial:true, coldProbe:true}),
    call(0x402020n, bytes(3, 4), {branchPage:true}, page(0x405000n, 9, 8)),
    call(0x502020n, bytes(3, 4), {branchPage:true}, page(0x503000n, 9, 8)),
    call(0x402020n, bytes(3, 4), {branchPage:true}, page(0x403000n, 9, 7)),
    call(0x404031n, bytes(5), {tailChaining:true, branchPage:false}),
    call(0x404030n, bytes(5), {branchPage:false, tailChaining:true}),
  ];
  assert.deepEqual(compareTraces([cold, branch, jit], actual), {
    cold:{total:3, exact:1, relocated:1, unmatched:1, samePc:2, invalid:0},
    jit:{total:5, exact:1, relocated:2, unmatched:2, samePc:3, invalid:0},
    invalidTraining:0,
  });
});

test('parameters, page presence and byte offsets are part of the match', () => {
  const backing = bytes(0, 1, 2, 0);
  const training = call(0x401100n, backing.subarray(1, 3), {branchPage:true});
  const actual = [
    call(0x401100n, bytes(1, 2), {branchPage:true}, null, 9),
    call(0x401100n, bytes(1, 2), {branchPage:true}, null, 8, 65),
    call(0x401100n, bytes(1, 2), {branchPage:false}),
    call(0x401100n, bytes(1, 2), {branchPage:true}, page(0x402000n, 4)),
    call(0x401100n, bytes(1, 2), {branchPage:true}),
  ];
  assert.deepEqual(compareTraces([training, null], [...actual, null]), {
    cold:{total:0, exact:0, relocated:0, unmatched:0, samePc:0, invalid:0},
    jit:{total:6, exact:1, relocated:0, unmatched:5, samePc:5, invalid:1},
    invalidTraining:1,
  });
});
