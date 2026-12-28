// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {serialize, deserialize} from 'node:v8';
import {wrapCompiler} from './warm-compiler.mjs';

function mockCompiler() {
  let page = null, decoded = 0;
  const events = [];
  return {
    events,
    stageBranchPage(base, bytes) {
      events.push(['stage', base, Array.from(bytes)]);
      page = {base, bytes:Uint8Array.from(bytes)};
    },
    clearBranchPage() { events.push(['clear']); page = null; },
    getLastDecodedBytes() { return decoded; },
    compile(pc, input, limit, pages, options = {}) {
      events.push(['compile', pc, Array.from(input), limit, pages, {...options}, page?.base ?? null]);
      decoded = input.length + (page?.bytes[0] ?? 0);
      if (options.branchPage && !page) return {needBranchPage:0x402000n};
      const code = Uint8Array.of(input[0], page?.bytes[0] ?? 0, limit & 255);
      const telemetry = {decoded:1, markers:[0], nested:{value:pages}};
      return options.coldTrial ? {coldIR:code, telemetry} : {block:code, telemetry};
    },
  };
}

const input = Uint8Array.of(0x48, 0x89, 0xd8);
const page = Uint8Array.of(7, 8, 9);
const coldOptions = {coldTrial:true, coldProbe:true};
const jitOptions = {branchPage:true, tailChaining:true};
const recording = wrapCompiler(mockCompiler(), {record:true});
recording.api.stageBranchPage(0x402000n, page);
page[0] = 99; // The compiler already staged the original bytes.
assert(recording.api.compile(0x401000n, input, 4, 64, coldOptions).coldIR);
recording.api.clearBranchPage();
assert.equal(recording.api.compile(0x401040n, input, 4, 64, jitOptions).needBranchPage, 0x402000n);
recording.api.stageBranchPage(0x402000n, Uint8Array.of(7, 8, 9));
assert(recording.api.compile(0x401040n, input, 4, 64, jitOptions).block);
recording.api.clearBranchPage();
assert.equal(recording.trace.length, 3);
assert.deepEqual(Array.from(recording.trace[0].page.bytes), [7, 8, 9]);
input[0] = 0;
assert.equal(recording.trace[0].args[1][0], 0x48, 'record owns the input');
assert.deepEqual({calls:recording.snapshot().calls, cold:recording.snapshot().coldCalls,
  jit:recording.snapshot().jitCalls}, {calls:3, cold:1, jit:2});

const trace = deserialize(serialize(recording.trace));
const raw = mockCompiler();
const warm = wrapCompiler(raw);
assert.deepEqual(warm.replay(trace, false), {replayed:3, entries:0, bytes:0});
assert.equal(warm.snapshot().calls, 0, 'replay is excluded from measurement');
assert.deepEqual(raw.events.map(e => e[0]),
  ['stage','compile','clear','compile','clear','stage','compile','clear']);
assert.equal(warm.replay(trace, true).replayed, 3);
assert.equal(warm.snapshot().entries, 3);
const before = raw.events.filter(e => e[0] === 'compile').length;
warm.api.stageBranchPage(0x402000n, Uint8Array.of(7, 8, 9));
const first = warm.api.compile(...trace[0].args);
assert.deepEqual(Array.from(first.coldIR), [0x48, 7, 4]);
assert.equal(warm.api.getLastDecodedBytes(), 10);
first.coldIR[0] = 0;
first.telemetry.markers[0] = 99;
const second = warm.api.compile(...trace[0].args);
assert.equal(second.coldIR[0], 0x48);
assert.equal(second.telemetry.markers[0], 0, 'cache results are independently copied');
warm.api.clearBranchPage();
assert.equal(warm.api.compile(...trace[1].args).needBranchPage, 0x402000n,
  'status 5 remains a page request, with no grant or staged page');
assert.equal(warm.snapshot().jitHits, 0, "a request for a second page is not a translated block");
warm.api.stageBranchPage(0x402000n, Uint8Array.of(7, 8, 9));
assert.equal(warm.api.compile(...trace[2].args).block[1], 7);
warm.api.clearBranchPage();
assert.equal(raw.events.filter(e => e[0] === 'compile').length, before);
assert.deepEqual({hits:warm.snapshot().hits, cold:warm.snapshot().coldHits,
  jit:warm.snapshot().jitHits, calls:warm.snapshot().calls}, {hits:4, cold:2, jit:1, calls:0});

// A different staged page, input, limit, pages, or option must compile again.
warm.api.stageBranchPage(0x402000n, Uint8Array.of(8, 8, 9));
assert.equal(warm.api.compile(...trace[2].args).block[1], 8);
warm.api.clearBranchPage();
const changed = trace[0].args[1].slice(); changed[1] ^= 1;
warm.api.compile(0x401000n, changed, 4, 64, coldOptions);
warm.api.compile(0x401000n, trace[0].args[1], 5, 64, coldOptions);
warm.api.compile(0x401000n, trace[0].args[1], 4, 65, coldOptions);
warm.api.compile(0x401000n, trace[0].args[1], 4, 64, {...coldOptions, coldReadOnly:true});
assert.equal(warm.snapshot().calls, 5);
assert.equal(raw.events.filter(e => e[0] === 'compile').length, before + 5);
assert.equal(warm.trace.length, 0);
warm.clear();
assert.deepEqual(warm.snapshot(), {hits:0, coldHits:0, jitHits:0, calls:0,
  coldCalls:0, jitCalls:0, coldMs:0, jitMs:0, entries:0, bytes:0});
console.log('WARM_COMPILER_MOCK_OK');
