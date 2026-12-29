// SPDX-License-Identifier: MIT
// Diagnostic-only limit bisection for Ruby startup compiler snapshots.
import { chromium } from 'playwright-core';
import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import registry from '../registry.mjs';

const compiler = process.env.PREVIEW_DIGEST;
assert.match(compiler ?? '', /^[0-9a-f]{64}$/, 'pinned preview compiler digest');
const image = 'ruby@sha256:116b27bdc5453ebb6f185d635b64cda3ab95415035b9467f8f21622762fbfe2f';
const expected = ['seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace'].includes(process.env.C3_DIAG_ARM) ? 'C3_RUBY_OK' : '333328333350000';
const resultDir = 'ruby-startup-trace-results';
await mkdir(resultDir, { recursive: true });

const server = (await import('../server.mjs')).serve(0, async (req, res) => {
  const response = await registry.fetch(
    new Request('http://127.0.0.1:' + server.address().port + req.url, { headers: req.headers }),
    {},
    { waitUntil() {} },
  );
  res.writeHead(response.status, Object.fromEntries(response.headers));
  Readable.fromWeb(response.body)
    .on('error', (err) => res.destroy(err))
    .pipe(res);
});
await once(server, 'listening');

const diagnosticArm = process.env.C3_DIAG_ARM ?? 'default64';
const launchCount = Number(process.env.C3_LAUNCHES ?? 30);
assert.ok(['default64', 'all1', 'all2_notail', 'notail64', 'seedcapture', 'seedreplay', 'seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace', 'siphashtrace', 'startuptrace', 'nocache', 'noaslr', 'fixedseed', 'nostage16a4d6', 'pc1_16a4d6', 'pc1_pair', 'pc1_three', 'pc1_four'].includes(diagnosticArm), 'known diagnostic arm');
assert.ok(Number.isInteger(launchCount) && launchCount >= 1 && launchCount <= 30, 'launch count is between 1 and 30');
const detailedTrace = (launchCount === 1 && diagnosticArm !== 'startuptrace') || ['seedreplay', 'seedstatetrace', 'pc1_16a4d6', 'pc1_pair', 'pc1_three', 'pc1_four'].includes(diagnosticArm);

function instrumentWorker(source, arm) {
  const declaration = `let vm;
let c3TraceInvocation = ${arm === 'startuptrace' ? -1 : 'null'};
let c3TraceTotal = 0;
let c3TraceStored = 0;
let c3TraceRecords = [];
let c3TracePrefixRecords = [];
let c3TracePrefixSent = 0;
let c3TraceLimitCounts = {};
let c3BranchStageOverrideCount = 0;
let c3RubyBase = null;
let c3RubyAnchorPc = null;
let c3PostAnchorCalls = 0;
let c3RawCalls = 0;
let c3OffsetMode = 'all2';
let c3OffsetLow = 0n;
let c3OffsetHigh = 0n;
let c3RubyPcInventory = new Set();
let c3StateTrace = [];
let c3MemoryTrace = [];
let c3StateFrameBase = null;
let c3StateFrameScan = null;
let c3MemoryTraceImports = [];
const c3DiagArm = ${JSON.stringify(arm)};
const c3StartupTrace = c3DiagArm === 'startuptrace';
const c3FullTrace = ${launchCount === 1 && diagnosticArm !== 'startuptrace'};
const c3DetailedTrace = ${detailedTrace};
const c3ExactHashes = new Set([
  '456d0292e4334202', '7f8b59cb7a6eafdb', '92143def186f053f',
  '5a1f130917b136a7', '236d23a71a2e6079', 'fe95a7de19b42583',
  'd232609ae4f681ce', '9d5581c51aab071b', 'a2cafad86ddfa586',
  '95c18db1eb424733',
]);
function c3Number(value) { return typeof value === 'bigint' ? Number(value) : Number(value); }
function c3Hex64(value) { return '0x' + BigInt.asUintN(64, BigInt(value)).toString(16).padStart(16, '0'); }
function c3FrameSnapshot(buffer, base) {
  const offset = Number(base);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + 4184 > buffer.byteLength) return null;
  const view = new DataView(buffer);
  const rip = view.getBigUint64(offset + 24, true);
  const gpr = (index) => view.getBigUint64(offset + 32 + index * 8, true);
  const nzcv = view.getUint32(offset + 1032, true);
  const pf = view.getUint32(offset + 16, true) & 255;
  const aux = view.getUint32(offset + 20, true);
  let parity = pf ^ 1;
  parity ^= parity >>> 4;
  parity ^= parity >>> 2;
  parity ^= parity >>> 1;
  let eflags = ((nzcv >>> 24) & 192) | (((nzcv >>> 29) ^ 1) & 1) |
    ((nzcv >>> 17) & 2048) | ((pf ^ aux) & 16) | ((parity & 1) << 2);
  const w0 = view.getBigUint64(offset + 1008, true) & 0x0000010001000100n;
  const w1 = view.getBigUint64(offset + 1016, true);
  const w1m = w1 & 0x0101010100000101n;
  const w2 = view.getBigUint64(offset + 1024, true) & 0x0000010101010101n;
  eflags |= Number((w0 >> 8n) & 1n) << 1;
  eflags |= Number((w0 >> 24n) & 1n) << 3;
  eflags |= Number((w0 >> 40n) & 1n) << 5;
  eflags |= Number(w1m & 1n) << 8;
  eflags |= Number((w1m >> 8n) & 1n) << 9;
  eflags |= Number((w1 >> 23n) & 1n) << 10;
  eflags |= Number((w1m >> 32n) & 1n) << 12;
  eflags |= Number((w1m >> 40n) & 1n) << 13;
  eflags |= Number((w1m >> 48n) & 1n) << 14;
  eflags |= Number((w1m >> 56n) & 1n) << 15;
  eflags |= Number(w2 & 1n) << 16;
  eflags |= Number((w2 >> 8n) & 1n) << 17;
  eflags |= Number((w2 >> 16n) & 1n) << 18;
  eflags |= Number((w2 >> 24n) & 1n) << 19;
  eflags |= Number((w2 >> 32n) & 1n) << 20;
  eflags |= Number((w2 >> 40n) & 1n) << 21;
  return {
    frameOffset: c3Hex64(offset), rip: c3Hex64(rip),
    rax: c3Hex64(gpr(0)), rcx: c3Hex64(gpr(1)), rdx: c3Hex64(gpr(2)), rbx: c3Hex64(gpr(3)),
    rsp: c3Hex64(gpr(4)), rbp: c3Hex64(gpr(5)), rsi: c3Hex64(gpr(6)), rdi: c3Hex64(gpr(7)),
    r8: c3Hex64(gpr(8)), r9: c3Hex64(gpr(9)), r10: c3Hex64(gpr(10)), r11: c3Hex64(gpr(11)),
    r12: c3Hex64(gpr(12)), r13: c3Hex64(gpr(13)), r14: c3Hex64(gpr(14)), r15: c3Hex64(gpr(15)),
    eflags: '0x' + eflags.toString(16),
    budget: view.getUint32(offset + 4112, true),
    accessPc: c3Hex64(view.getBigUint64(offset + 4160, true)),
  };
}
function c3LocateFrame(memory, pc) {
  const buffer = memory.buffer;
  if (c3StateFrameBase !== null) return c3FrameSnapshot(buffer, c3StateFrameBase);
  if (c3StateFrameScan?.attempted) return null;
  const target = BigInt(pc);
  const low = Number(target & 0xffffffffn);
  const high = Number((target >> 32n) & 0xffffffffn);
  const words = new Uint32Array(buffer);
  const matches = [];
  const lastBase = buffer.byteLength - 4184;
  for (let base = 0; base <= lastBase; base += 64) {
    const word = (base + 24) >>> 2;
    if (words[word] === low && words[word + 1] === high) {
      matches.push(base);
      if (matches.length === 4) break;
    }
  }
  c3StateFrameScan = {
    attempted: true,
    matches: matches.map((value) => '0x' + value.toString(16)),
    candidateSnapshots: matches.map((value) => c3FrameSnapshot(buffer, value)),
    searchedBytes: buffer.byteLength,
  };
  if (matches.length > 0) {
    c3StateFrameBase = matches[0];
    return c3FrameSnapshot(buffer, c3StateFrameBase);
  }
  return null;
}
function c3SnapshotAt(memory, base) {
  if (base === null || base === undefined) return null;
  return c3FrameSnapshot(memory.buffer, base);
}
function c3Hash(bytes) {
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (const byte of bytes) {
    a = Math.imul(a ^ byte, 0x01000193) >>> 0;
    b = (Math.imul(b ^ byte, 0x85ebca6b) + 0xc2b2ae35) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}
const send = (type, value) => postMessage({ type, value });`;
  const sendLine = 'const send = (type, value) => postMessage({ type, value });';
  const workerHead = 'let vm;\n' + sendLine;
  assert.equal(source.split(workerHead).length, 2, 'worker declarations');
  source = source.replace(workerHead, declaration);

  const rawCounter = '          raw[name] = (...args) => {\n            calls++;';
  assert.equal(source.split(rawCounter).length, 2, 'raw compiler wrapper loop');
  source = source.replaceAll(rawCounter, '          raw[name] = (...args) => {\n            calls++;\n            c3RawCalls++;');

  const install = '        imports.wafex = memo.imports;';
  assert.equal(source.split(install).length, 2, 'memo import installation');
  const memoStats = '      hits: memo.snapshot.hits - memo.snapshot.branchHintHits,';
  assert.equal(source.split(memoStats).length, 2, 'memo shutdown counters');
  source = source.replace(memoStats, `      hits: memo.snapshot.hits - memo.snapshot.branchHintHits,
      misses: memo.snapshot.misses,
      bypasses: memo.snapshot.bypasses,
      entries: memo.snapshot.entries,
      twoPageHits: memo.snapshot.twoPageHits,`);
  source = source.replace(install, `        const measured = {...(['nocache', 'seedlimitmatrix', 'seedstatetrace'].includes(c3DiagArm) ? raw : memo.imports)};
        if (c3DiagArm === 'seedstatetrace') {
          for (const [name, frameIndex, widthIndex] of [
            ['WafexMemoryLoad', 1, 2], ['WafexMemoryStore', 2, 3], ['WafexMemoryAtomic', 3, 4],
          ]) {
            const original = imports.env?.[name];
            if (typeof original !== 'function') {
              c3MemoryTraceImports.push({name, available: false});
              continue;
            }
            const wrapped = function (...args) {
              const result = original.apply(this, args);
              if (c3TraceInvocation !== null && c3MemoryTrace.length < 8192) {
                const state = c3SnapshotAt(imports.env.memory, args[frameIndex]);
                const address = BigInt(args[0]);
                const r13 = state ? BigInt(state.r13) : null;
                const accessPc = state ? BigInt(state.accessPc) : 0n;
                const inTarget = c3RubyBase !== null && accessPc >= c3RubyBase + 0x1305f0n && accessPc < c3RubyBase + 0x130710n;
                if (inTarget || (r13 !== null && (address === r13 || address === r13 + 8n))) {
                  c3MemoryTrace.push({
                    name,
                    frame: c3Hex64(args[frameIndex]),
                    accessPc: c3Hex64(accessPc),
                    address: c3Hex64(address),
                    width: c3Number(args[widthIndex]),
                    result: typeof result === 'bigint' || typeof result === 'number' ? c3Hex64(result) : null,
                    value: name === 'WafexMemoryStore' || name === 'WafexMemoryAtomic' ? c3Hex64(args[1]) : null,
                    expected: name === 'WafexMemoryAtomic' ? c3Hex64(args[2]) : null,
                    operation: name === 'WafexMemoryAtomic' ? c3Number(args[5]) : null,
                    r13: state?.r13 ?? null,
                    eflags: state?.eflags ?? null,
                  });
                }
              }
              return result;
            };
            try {
              imports.env[name] = wrapped;
              c3MemoryTraceImports.push({name, available: imports.env[name] === wrapped});
            } catch {
              c3MemoryTraceImports.push({name, available: false, reason: 'not-writable'});
            }
          }
        }
        for (const name of ['compile_snapshot', 'compile_snapshot_2page']) {
          const compile = measured[name];
          if (typeof compile !== 'function') continue;
          measured[name] = (...args) => {
            const tracing = c3TraceInvocation !== null;
            const rawBefore = c3RawCalls;
            const twoPage = name === 'compile_snapshot_2page';
            const inputPtr = c3Number(args[1]);
            const inputLength = c3Number(args[2]);
            const page2Ptr = twoPage ? c3Number(args[4]) : null;
            const page2Length = twoPage ? c3Number(args[5]) : 0;
            const countPtr = c3Number(args[twoPage ? 6 : 3]);
            const outputPtr = c3Number(args[twoPage ? 7 : 4]);
            let inputHash = null, inputHead = null, inputHex = null, pc = null;
            const limitIndex = twoPage ? 9 : 6;
            const requestedLimit = c3Number(args[limitIndex]);
            let effectiveLimit = requestedLimit;
            let moduleClass = 'pre-anchor';
            let limitOverridden = false;
            let captureFullBlock = false;
            let page2Hash = null, page2Head = null, page2Hex = null;
            let pcValue = null, relativePc = null;
            if (tracing) {
              const keepTraceData = c3StartupTrace || c3FullTrace || c3TraceTotal < 512 || c3RubyBase === null ||
                (c3DetailedTrace && c3RubyBase !== null && c3PostAnchorCalls < 16000);
              pc = typeof args[0] === 'bigint' ? args[0].toString(16) : Number(args[0]).toString(16);
              if (keepTraceData) {
                try {
                  const input = new Uint8Array(imports.env.memory.buffer, inputPtr, inputLength);
                  inputHash = c3Hash(input);
                  inputHead = Array.from(input.subarray(0, 32), b => b.toString(16).padStart(2, '0')).join('');
                  if ((c3StartupTrace && c3TraceTotal < 16) ||
                      (!c3StartupTrace && (c3TraceTotal < 256 || c3ExactHashes.has(inputHash))))
                    inputHex = Array.from(input, b => b.toString(16).padStart(2, '0')).join('');
                } catch {}
              }
              pcValue = BigInt('0x' + pc);
              if (c3RubyBase === null && inputLength === 960 && inputHash === '5e0dcae0eede4f8a' && (pcValue & 0xfffn) === 0n) {
                c3RubyBase = pcValue - 0x66000n;
                c3RubyAnchorPc = pc;
              }
              if (c3RubyBase !== null)
                moduleClass = pcValue >= c3RubyBase + 0x66000n && pcValue < c3RubyBase + 0x648000n ? 'libruby' : 'non-libruby';
              if (c3DiagArm === 'nostage16a4d6' && twoPage && moduleClass === 'libruby' &&
                  c3RubyBase !== null && pcValue - c3RubyBase === 0x16a4d6n &&
                  (c3Number(args[10]) & 0x01000000) !== 0) {
                args[10] = typeof args[10] === 'bigint' ? 0n : 0;
                c3BranchStageOverrideCount++;
              }
              relativePc = c3RubyBase === null ? null : pcValue - c3RubyBase;
              if (c3DiagArm === 'seedoffsetsearch' && moduleClass === 'libruby' && relativePc !== null)
                c3RubyPcInventory.add(relativePc.toString(16));
              if (c3RubyBase !== null) {
                captureFullBlock = c3DetailedTrace && (c3PostAnchorCalls < 512 ||
                  (c3PostAnchorCalls >= 14000 && c3PostAnchorCalls < 16000));
                if (['seedoffsetsearch', 'seedpairverify', 'seedstatetrace'].includes(c3DiagArm) && c3OffsetMode === 'exact4' && relativePc === c3OffsetLow)
                  captureFullBlock = true;
                if (['seedoffsetsearch', 'seedpairverify', 'seedstatetrace'].includes(c3DiagArm) && c3OffsetMode === 'exact2' && relativePc === c3OffsetLow)
                  captureFullBlock = true;
                if (c3DiagArm === 'seedpairverify' && c3OffsetMode === 'pair4' && (relativePc === c3OffsetLow || relativePc === c3OffsetHigh))
                  captureFullBlock = true;
                if (['seedpairverify', 'seedstatetrace'].includes(c3DiagArm) && c3OffsetMode === 'range4' && relativePc >= c3OffsetLow && relativePc < c3OffsetHigh)
                  captureFullBlock = true;
                if (['seedpairverify', 'seedstatetrace'].includes(c3DiagArm) && c3OffsetMode === 'all2' && relativePc === 0x1305fbn)
                  captureFullBlock = true;
                if (c3DiagArm === 'seedstatetrace' && c3OffsetMode === 'all2' &&
                    (relativePc === 0x13065bn || relativePc === 0x13065en))
                  captureFullBlock = true;
                if (c3DiagArm === 'siphashtrace' && relativePc >= 0x27d100n && relativePc < 0x27d200n)
                  captureFullBlock = true;
                c3PostAnchorCalls++;
                if (captureFullBlock && inputHex === null) {
                  try {
                    const input = new Uint8Array(imports.env.memory.buffer, inputPtr, inputLength);
                    inputHash = c3Hash(input);
                    inputHead = Array.from(input.subarray(0, 32), b => b.toString(16).padStart(2, '0')).join('');
                    inputHex = Array.from(input, b => b.toString(16).padStart(2, '0')).join('');
                  } catch {}
                }
                if (captureFullBlock && twoPage) {
                  try {
                    const page2 = new Uint8Array(imports.env.memory.buffer, page2Ptr, page2Length);
                    page2Hash = c3Hash(page2);
                    page2Head = Array.from(page2.subarray(0, 32), b => b.toString(16).padStart(2, '0')).join('');
                    page2Hex = Array.from(page2, b => b.toString(16).padStart(2, '0')).join('');
                  } catch {}
                }
              }
              const targetedPc = c3DiagArm === 'pc1_16a4d6' && relativePc === 0x16a4d6n ||
                c3DiagArm === 'pc1_pair' && (relativePc === 0x16a4d6n || relativePc === 0x394009n) ||
                c3DiagArm === 'pc1_three' && (relativePc === 0x16a4d6n || relativePc === 0x394009n || relativePc === 0x394072n) ||
                c3DiagArm === 'pc1_four' && (relativePc === 0x16a4d6n || relativePc === 0x394009n || relativePc === 0x394072n || relativePc === 0x18d099n);
              let offsetTargetLimit = null;
              if (['seedoffsetsearch', 'seedpairverify', 'seedstatetrace'].includes(c3DiagArm)) {
                if (c3OffsetMode === 'all2') offsetTargetLimit = 2;
                else if (c3OffsetMode === 'library4') offsetTargetLimit = moduleClass === 'libruby' ? 4 : 2;
                else if (c3OffsetMode === 'nonlibrary4') offsetTargetLimit = moduleClass === 'non-libruby' ? 4 : 2;
                else if (c3OffsetMode === 'preanchor4') offsetTargetLimit = moduleClass === 'pre-anchor' ? 4 : 2;
                else if (c3OffsetMode === 'range4') offsetTargetLimit = moduleClass === 'libruby' && relativePc >= c3OffsetLow && relativePc < c3OffsetHigh ? 4 : 2;
                else if (c3OffsetMode === 'exact4') offsetTargetLimit = moduleClass === 'libruby' && relativePc === c3OffsetLow ? 4 : 2;
                else if (c3OffsetMode === 'exact2') offsetTargetLimit = 2;
                else if (c3OffsetMode === 'pair4') offsetTargetLimit = moduleClass === 'libruby' && (relativePc === c3OffsetLow || relativePc === c3OffsetHigh) ? 4 : 2;
                else throw new Error('unknown C3 offset mode ' + c3OffsetMode);
              }
              const matrixLimit = c3DiagArm === 'seedlimitmatrix'
                ? [2, 3, 4, 5, 6, 64][c3TraceInvocation]
                : null;
              const forcedLimit = matrixLimit ?? offsetTargetLimit ?? (c3DiagArm === 'all1' ? 1 : c3DiagArm === 'all2_notail' ? 2 : null);
              const cap = forcedLimit !== null || (moduleClass === 'libruby' && targetedPc);
              // Keep an existing one-instruction request at one; never inflate it.
              const targetLimit = forcedLimit ?? 1;
              if (cap && requestedLimit > targetLimit) {
                args[limitIndex] = typeof args[limitIndex] === 'bigint' ? BigInt(targetLimit) : targetLimit;
                effectiveLimit = targetLimit;
                limitOverridden = requestedLimit !== effectiveLimit;
              }
              const counts = c3TraceLimitCounts[moduleClass] ??= { calls: 0, requested: {}, effective: {}, overridden: 0 };
              counts.calls++;
              counts.requested[requestedLimit] = (counts.requested[requestedLimit] ?? 0) + 1;
              counts.effective[effectiveLimit] = (counts.effective[effectiveLimit] ?? 0) + 1;
              if (limitOverridden) counts.overridden++;
              if (captureFullBlock) {
                send('diagnostic-before', {
                  invocation: c3TraceInvocation,
                  index: c3TraceTotal,
                  afterAnchorIndex: c3PostAnchorCalls - 1,
                  arm: c3DiagArm,
                  pc,
                  inputLength,
                  inputHash,
                  inputHead,
                  inputHex,
                  moduleClass,
                  twoPage,
                  page2Base: twoPage ? (typeof args[3] === 'bigint' ? args[3].toString(16) : Number(args[3]).toString(16)) : null,
                  page2Length,
                  page2Hash,
                  page2Head,
                  page2Hex,
                  flags: args[twoPage ? 10 : 7] === undefined ? null : c3Number(args[twoPage ? 10 : 7]),
                  requestedLimit,
                  effectiveLimit,
                  limitOverridden,
                });
              }
            }
            const stateWindow = relativePc !== null && (
              (relativePc >= 0x130000n && relativePc < 0x131000n) ||
              (relativePc >= 0x16a000n && relativePc < 0x16b000n) ||
              (relativePc >= 0x18d000n && relativePc < 0x18e000n) ||
              (relativePc >= 0x27d000n && relativePc < 0x27e000n) ||
              (relativePc >= 0x394000n && relativePc < 0x395000n));
            const stateBeforeCompile = tracing && ['seedstatetrace', 'siphashtrace'].includes(c3DiagArm) && stateWindow
              ? c3LocateFrame(imports.env.memory, pcValue)
              : null;
            const result = compile(...args);
            const stateAfterCompile = tracing && ['seedstatetrace', 'siphashtrace'].includes(c3DiagArm) && stateWindow && c3StateFrameBase !== null
              ? c3SnapshotAt(imports.env.memory, c3StateFrameBase)
              : null;
            if (stateWindow && ['seedstatetrace', 'siphashtrace'].includes(c3DiagArm) && c3StateTrace.length < 8192) {
              c3StateTrace.push({
                callIndex: c3TraceTotal,
                relativePc: relativePc.toString(16),
                beforeCompile: stateBeforeCompile,
                afterCompile: stateAfterCompile,
                stateCapture: stateBeforeCompile && BigInt(stateBeforeCompile.rip) === pcValue ? 'matched-request-pc' : stateBeforeCompile ? 'frame-rip-differs' : 'frame-unavailable',
              });
            }
            if (tracing) {
              const status = c3Number(result);
              const keepRecord = c3StartupTrace || (c3DetailedTrace && (c3FullTrace || c3TraceTotal < 512 || captureFullBlock ||
                (c3RubyBase !== null && c3PostAnchorCalls <= 16000))) || captureFullBlock;
              let decoded = null, moduleHash = null, moduleHead = null, moduleHex = null, moduleLength = 0;
              try {
                const memory = imports.env.memory.buffer;
                if (status >= 8 && keepRecord) {
                  moduleLength = status;
                  const moduleBytes = new Uint8Array(memory, outputPtr, moduleLength);
                  moduleHash = c3Hash(moduleBytes);
                  moduleHead = Array.from(moduleBytes.subarray(0, 24), b => b.toString(16).padStart(2, '0')).join('');
                  if ((c3StartupTrace && c3TraceTotal < 16) ||
                      (!c3StartupTrace && (c3TraceTotal < 256 || c3ExactHashes.has(inputHash) || captureFullBlock)))
                    moduleHex = Array.from(moduleBytes, b => b.toString(16).padStart(2, '0')).join('');
                  if (countPtr >= 0 && countPtr <= memory.byteLength - 4)
                    decoded = new DataView(memory).getUint32(countPtr, true);
                }
              } catch {}
              c3TraceTotal++;
              const scalarArgs = c3ExactHashes.has(inputHash) || captureFullBlock
                ? args.map((value) => typeof value === 'bigint'
                  ? '0x' + value.toString(16)
                  : typeof value === 'number' ? '0x' + Math.trunc(value).toString(16) : String(value))
                : null;
              if (keepRecord) {
                const traceRecord = [
                  name === 'compile_snapshot_2page' ? 2 : 1,
                  pc,
                  inputLength,
                  inputHash,
                  inputHead,
                  c3Number(args[twoPage ? 9 : 6]),
                  twoPage ? c3Number(args[10]) : null,
                  status,
                  decoded,
                  moduleLength,
                  moduleHash,
                  moduleHead,
                  c3RawCalls === rawBefore,
                  inputHex,
                  moduleHex,
                  scalarArgs,
                  moduleClass,
                  requestedLimit,
                  effectiveLimit,
                  limitOverridden,
                  twoPage,
                  twoPage ? (typeof args[3] === 'bigint' ? args[3].toString(16) : Number(args[3]).toString(16)) : null,
                  page2Length,
                  page2Hash,
                  page2Head,
                  page2Hex,
                  moduleClass === 'libruby' && c3RubyBase !== null
                    ? (BigInt('0x' + pc) - c3RubyBase).toString(16)
                    : null,
                ];
                c3TraceRecords.push(traceRecord);
                if (c3StartupTrace && c3TracePrefixRecords.length < 10000) c3TracePrefixRecords.push(traceRecord);
                c3TraceStored++;
                if (c3StartupTrace && c3TraceRecords.length > 128) c3TraceRecords.shift();
              }
              if (captureFullBlock || (c3StartupTrace && c3TraceTotal % 32 === 0)) {
                const prefix = c3StartupTrace ? c3TracePrefixRecords.slice(c3TracePrefixSent) : [];
                c3TracePrefixSent += prefix.length;
                send('diagnostic-batch', {
                  invocation: c3TraceInvocation,
                  total: c3TraceTotal,
                  records: c3TraceRecords.slice(),
                  prefix,
                  recordsComplete: !c3StartupTrace && (!c3DetailedTrace || c3TraceTotal === c3TraceStored),
                  recordsCollected: c3DetailedTrace || c3StartupTrace,
                  startupRing: c3StartupTrace,
                  arm: c3DiagArm,
                  rubyAnchorPc: c3RubyAnchorPc,
                  rubyBase: c3RubyBase === null ? null : c3RubyBase.toString(16),
                  limitCounts: c3TraceLimitCounts,
                  branchStageOverrideCount: c3BranchStageOverrideCount,
                });
                if (!c3StartupTrace) c3TraceRecords = [];
              }
            }
            return result;
          };
        }
        imports.wafex = measured;`);

  const serialLine = "      serial = (serial + part).slice(-4096);";
  assert.equal(source.split(serialLine).length, 2, 'worker output handler');
  source = source.replace(serialLine, `      const begin = part.match(/C3TRACE_BEGIN_(\\d+)/);
      if (begin && c3DiagArm === 'startuptrace' && c3TraceInvocation === -1) {
        const prefix = c3TracePrefixRecords.slice(c3TracePrefixSent);
        c3TracePrefixSent += prefix.length;
        send('diagnostic', {invocation: -1, total: c3TraceTotal, records: c3TraceRecords.slice(),
          prefix,
          recordsComplete: false, recordsCollected: true, startupRing: true, arm: c3DiagArm,
          rubyAnchorPc: c3RubyAnchorPc, rubyBase: c3RubyBase === null ? null : c3RubyBase.toString(16),
          limitCounts: c3TraceLimitCounts, branchStageOverrideCount: c3BranchStageOverrideCount});
      }
      if (begin) {
        c3TraceInvocation = Number(begin[1]);
        c3TraceTotal = 0;
        c3TraceStored = 0;
        c3TraceRecords = [];
        c3TracePrefixRecords = [];
        c3TracePrefixSent = 0;
        c3TraceLimitCounts = {};
        c3BranchStageOverrideCount = 0;
        c3RubyBase = null;
        c3RubyAnchorPc = null;
        c3PostAnchorCalls = 0;
        c3RubyPcInventory = new Set();
        c3StateTrace = [];
        c3MemoryTrace = [];
      }
      const offsetConfig = part.match(/C3OFFSET_CFG_(all2|library4|nonlibrary4|preanchor4|range4|exact4|exact2|pair4)_([0-9a-f]*)_([0-9a-f]*)/);
      if (offsetConfig && ['seedoffsetsearch', 'seedpairverify', 'seedstatetrace'].includes(c3DiagArm)) {
        c3OffsetMode = offsetConfig[1];
        c3OffsetLow = offsetConfig[2] ? BigInt('0x' + offsetConfig[2]) : 0n;
        c3OffsetHigh = offsetConfig[3] ? BigInt('0x' + offsetConfig[3]) : 0n;
      }
      const end = part.match(/C3TRACE_END_(\\d+)/);
      if (end && c3TraceInvocation === Number(end[1])) {
        const prefix = c3StartupTrace ? c3TracePrefixRecords.slice(c3TracePrefixSent) : [];
        c3TracePrefixSent += prefix.length;
        send('diagnostic', {invocation: c3TraceInvocation, total: c3TraceTotal, records: c3TraceRecords,
          prefix,
          startupRing: c3StartupTrace,
          recordsComplete: !c3StartupTrace && (!c3DetailedTrace || c3TraceTotal === c3TraceStored),
          recordsCollected: c3DetailedTrace || c3StartupTrace,
          arm: c3DiagArm, rubyAnchorPc: c3RubyAnchorPc,
          rubyBase: c3RubyBase === null ? null : c3RubyBase.toString(16), limitCounts: c3TraceLimitCounts,
          branchStageOverrideCount: c3BranchStageOverrideCount,
          stateTrace: ['seedstatetrace', 'siphashtrace'].includes(c3DiagArm) ? c3StateTrace : [],
          memoryTrace: c3DiagArm === 'seedstatetrace' ? c3MemoryTrace : [],
          stateFrameScan: ['seedstatetrace', 'siphashtrace'].includes(c3DiagArm) ? c3StateFrameScan : null,
          memoryTraceImports: c3DiagArm === 'seedstatetrace' ? c3MemoryTraceImports : [],
          offsetMode: ['seedoffsetsearch', 'seedpairverify', 'seedstatetrace'].includes(c3DiagArm) ? c3OffsetMode : null,
          offsetInventory: c3DiagArm === 'seedoffsetsearch' && c3TraceInvocation === 0
            ? [...c3RubyPcInventory].sort((left, right) => BigInt('0x' + left) < BigInt('0x' + right) ? -1 : BigInt('0x' + left) > BigInt('0x' + right) ? 1 : 0)
            : []});
        c3TraceInvocation = null;
        c3TraceRecords = [];
      }
      serial = (serial + part).slice(-65536);`);
  return source;
}

const chrome = await chromium.launch({ channel: 'chrome' });
const ctx = await chrome.newContext();
const page = await ctx.newPage();
const results = [];
const diagnostics = [];
const diagnosticsForReport = () => ['seedoffsetsearch', 'seedpairverify', 'seedstatetrace'].includes(diagnosticArm)
  ? diagnostics.map(({ invocation, total, arm, rubyAnchorPc, rubyBase, limitCounts, branchStageOverrideCount, records, recordsComplete, recordsCollected, offsetMode, offsetInventory, stateTrace, memoryTrace, stateFrameScan, memoryTraceImports }) => ({
      invocation, total, arm, rubyAnchorPc, rubyBase, limitCounts, branchStageOverrideCount,
      records, recordsComplete, recordsCollected, offsetMode, offsetInventory,
      stateTrace, memoryTrace, stateFrameScan, memoryTraceImports,
    }))
  : launchCount === 1
  ? diagnostics
  : diagnostics.map(({ invocation, total, arm, rubyAnchorPc, rubyBase, limitCounts, branchStageOverrideCount, records, recordsComplete, recordsCollected }) => ({
      invocation, total, arm, rubyAnchorPc, rubyBase, limitCounts, branchStageOverrideCount, recordCount: records.length, recordsComplete, recordsCollected,
    }));
const partialsForReport = (rows) => launchCount === 1
  ? rows
  : rows.map(({ invocation, total, arm, rubyAnchorPc, rubyBase, limitCounts, branchStageOverrideCount, records, preCompile, recordsComplete }) => ({
      invocation, total, arm, rubyAnchorPc, rubyBase, limitCounts,
      branchStageOverrideCount,
      recordCount: records.length, recordsComplete, preCompileCount: preCompile.length,
      tailRecords: records.slice(-2).map((record) => record.slice(0, 13)),
    }));
const assetChecks = [];
const startedAt = new Date().toISOString();
let shutdown = null;
let guestCleanExit = false;
let stdlibSmoke = null;
let cleanupComplete = false;
let report = null;
let failureSnapshot = null;
let firstDifferences = [];
let noAslrAvailable = false;
let aslrPreflight = 'not-run';
let seedPreflight = null;
let offsetConfig = ['seedoffsetsearch', 'seedpairverify', 'seedstatetrace'].includes(diagnosticArm) ? { mode: 'all2', low: '', high: '' } : null;
let offsetSearch = diagnosticArm === 'seedoffsetsearch'
  ? { phase: 'inventory', replaySeed: process.env.C3_REPLAY_HEX ?? null, pinnedWafex: process.env.PREVIEW_SOURCE ?? null, pcs: [], low: 0, high: 0, mid: null, candidate: null, steps: [], moduleChecks: [] }
  : null;
const pairVerifyConfigs = [
  { mode: 'all2', low: '', high: '' },
  { mode: 'exact4', low: '1305fb', high: '' },
];
const stateTraceConfigs = [
  { mode: 'all2', low: '', high: '' },
  { mode: 'range4', low: '1305f9', high: '13066a' },
];
const pairVerification = diagnosticArm === 'seedpairverify'
  ? { candidate: 'libruby+0x1305fb', control: 'all2', targetLimit: 4, launches: [] }
  : null;

function nextOffsetRange() {
  if (offsetSearch.high - offsetSearch.low <= 1) {
    offsetSearch.candidate = offsetSearch.pcs[offsetSearch.low] ?? null;
    offsetConfig = { mode: 'exact4', low: offsetSearch.candidate ?? '', high: '' };
    offsetSearch.phase = 'exact4';
    return;
  }
  offsetSearch.mid = Math.floor((offsetSearch.low + offsetSearch.high) / 2);
  offsetConfig = {
    mode: 'range4',
    low: offsetSearch.pcs[offsetSearch.low],
    high: offsetSearch.pcs[offsetSearch.mid],
  };
  offsetSearch.phase = 'range4';
}

ctx.on('response', (response) => {
  if (new URL(response.url()).pathname !== '/preview/' + compiler + '.wasm') return;
  assetChecks.push((async () => {
    assert.ok(response.ok(), 'compiler HTTP status');
    const digest = createHash('sha256').update(await response.body()).digest('hex');
    assert.equal(digest, compiler, 'compiler response digest');
  })());
});

page.on('console', (message) => {
  if (message.text().startsWith('Image shutdown ')) shutdown = JSON.parse(message.text().slice(15));
});
await page.addInitScript(() => {
  window.serial = '';
  window.events = [];
  window.diagnostics = [];
  window.c3PartialDiagnostics = [];
  const NativeWorker = Worker;
  window.Worker = class extends NativeWorker {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', ({ data }) => {
        if (data.type === 'output') {
          window.serial += data.value.replaceAll('\r', '');
          window.events.push([window.serial.length, performance.now()]);
        }
        if (data.type === 'diagnostic-before' || data.type === 'diagnostic-batch') {
          let partial = window.c3PartialDiagnostics.find((row) => row.invocation === data.value.invocation);
          if (!partial) {
            partial = { invocation: data.value.invocation, total: 0, records: [], prefix: [], preCompile: [], arm: data.value.arm };
            window.c3PartialDiagnostics.push(partial);
          }
          if (data.type === 'diagnostic-before') partial.preCompile.push(data.value);
          else if (data.value.startupRing) {
            partial.total = data.value.total;
            partial.records = data.value.records.slice(-128);
            partial.prefix.push(...(data.value.prefix ?? []));
            partial.rubyAnchorPc = data.value.rubyAnchorPc;
            partial.rubyBase = data.value.rubyBase;
            partial.limitCounts = data.value.limitCounts;
          } else {
            partial.total = data.value.total;
            partial.records.push(...data.value.records);
            partial.rubyAnchorPc = data.value.rubyAnchorPc;
            partial.rubyBase = data.value.rubyBase;
            partial.limitCounts = data.value.limitCounts;
          }
        }
        if (data.type === 'diagnostic') {
          const index = window.c3PartialDiagnostics.findIndex((row) => row.invocation === data.value.invocation);
          if (index >= 0) {
            const partial = window.c3PartialDiagnostics.splice(index, 1)[0];
            data.value.records = data.value.startupRing
              ? partial.records.slice(-128)
              : partial.records.concat(data.value.records);
            data.value.prefix = partial.prefix.concat(data.value.prefix ?? []);
            data.value.preCompile = partial.preCompile;
            data.value.rubyAnchorPc ??= partial.rubyAnchorPc;
            data.value.rubyBase ??= partial.rubyBase;
            data.value.limitCounts ??= partial.limitCounts;
          }
          window.diagnostics.push(data.value);
        }
      });
    }
  };
});

let exitError = null;
try {
  const worker = await readFile('dist/run/worker.mjs', 'utf8');
  const tracedWorker = instrumentWorker(worker, diagnosticArm);
  await page.route('**/run/worker.mjs', async (route) =>
    route.fulfill({ response: await route.fetch(), body: tracedWorker }),
  );
  await page.goto('http://127.0.0.1:' + server.address().port + '/run/');
  await page.fill('#name', image);
  await page.locator('details').first().evaluate((element) => { element.open = true; });
  await page.fill('#args', '["/bin/sh","-l"]');
  const started = await page.evaluate(() => performance.now());
  await page.click('#run');

  async function marker(needle, timeout = ['all1', 'all2_notail'].includes(diagnosticArm) ? 900000 : 180000) {
    await page.waitForFunction(
      (value) => window.serial.includes(value) || document.querySelector('#stage[data-mode=error]'),
      needle,
      { timeout },
    );
    const at = await page.evaluate((value) => {
      const index = window.serial.indexOf(value);
      return index < 0 ? null : window.events.find((entry) => entry[0] >= index + value.length)?.[1] ?? null;
    }, needle);
    assert.ok(at, await page.locator('#stage').innerText());
    return at;
  }
  const shellMs = Math.round((await marker('# ')) - started);

  async function send(command) {
    await page.locator('.xterm-helper-textarea').focus();
    await page.keyboard.insertText(command);
    const offset = await page.evaluate(() => window.serial.length);
    await page.keyboard.press('Enter');
    return offset;
  }

  if (diagnosticArm === 'noaslr') {
    const offset = await send("mode=missing; if command -v setarch >/dev/null 2>&1; then if setarch x86_64 -R /bin/true >/dev/null 2>&1; then mode=enabled; else mode=blocked; fi; fi; printf 'C3ASLR_RES%s_%s\\n' 'ULT' \"$mode\"");
    await marker('C3ASLR_RESULT_');
    const preflightText = await page.evaluate((start) => window.serial.slice(start), offset);
    aslrPreflight = preflightText.match(/C3ASLR_RESULT_(enabled|blocked|missing)/)?.[1] ?? 'unobserved';
    noAslrAvailable = aslrPreflight === 'enabled';
  }

  if (['seedcapture', 'seedreplay', 'seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace', 'siphashtrace'].includes(diagnosticArm)) {
    const shim = process.env.C3_SEED_SHIM_BASE64 ?? '';
    assert.match(shim, /^[A-Za-z0-9+/=]+$/, 'captured musl getrandom shim is present');
    await send(": > /tmp/c3-getrandom.b64; printf 'C3SHIM_START%s\\n' 'READY'");
    await marker('C3SHIM_STARTREADY');
    for (let at = 0, part = 0; at < shim.length; at += 400, part++) {
      const chunk = shim.slice(at, at + 400);
      await send("printf '%s' '" + chunk + "' >> /tmp/c3-getrandom.b64; printf 'C3SHIM_PART%s_%s\\n' 'READY' " + part);
      await marker('C3SHIM_PARTREADY_' + part);
    }
    await send("base64 -d /tmp/c3-getrandom.b64 > /tmp/c3-getrandom.so && chmod 700 /tmp/c3-getrandom.so && printf 'C3SHIM_READY%s\\n' 'OK'");
    await marker('C3SHIM_READYOK');
    seedPreflight = process.env.C3_SEED_PREFLIGHT_LOG ?? null;
    assert.match(seedPreflight ?? '', /^len=24 flags=1 ret=24 hex=[0-9a-f]{48}$/, 'CI-side C probe must verify the musl shim before the seed diagnostic');
    if (['seedreplay', 'seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace', 'siphashtrace'].includes(diagnosticArm)) {
      assert.match(process.env.C3_REPLAY_HEX ?? '', /^[0-9a-f]{48}$/, 'one captured 24-byte failing getrandom result is available');
      assert.equal(process.env.C3_REPLAY_FLAGS, '1', 'replay flags match the captured blocking getrandom call');
    }
  }

  for (let i = 0; i < launchCount; i++) {
    if (diagnosticArm === 'seedpairverify') offsetConfig = pairVerifyConfigs[i];
    if (diagnosticArm === 'seedstatetrace') offsetConfig = stateTraceConfigs[i];
    if (['seedoffsetsearch', 'seedpairverify', 'seedstatetrace'].includes(diagnosticArm)) {
      const low = offsetConfig.low || '';
      const high = offsetConfig.high || '';
      const configMarker = `C3OFFSET_CFG_${offsetConfig.mode}_${low}_${high}`;
      await send(`printf 'C3OFFSET_CFG_%s_%s_%s\\n' '${offsetConfig.mode}' '${low}' '${high}'`);
      await marker(configMarker);
    }
    const begin = 'C3TRACE_BEGIN_' + i;
    // Split each marker in the shell command so terminal echo cannot satisfy
    // marker() before printf has actually run.
    await send("printf 'C3TRACE_BEG%s_%s\\n' 'IN' " + i);
    await marker(begin);
    const offset = await page.evaluate(() => window.serial.length);
    const hashWitness = ['fixedseed', 'seedcapture', 'seedreplay', 'seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace', 'siphashtrace'].includes(diagnosticArm) ? 'puts "C3_HASH_WITNESS=" + "wasys".hash.to_s; ' : '';
    const program = diagnosticArm === 'seedlimitmatrix'
      ? hashWitness + 'puts "C3_RUBY_OK"; puts "C3MAP_BEGIN"; print File.read("/proc/self/maps"); puts "C3MAP_END"'
      : ['seedoffsetsearch', 'seedpairverify', 'seedstatetrace'].includes(diagnosticArm)
        ? 'puts "C3_RUBY_OK"; ' + hashWitness + 'puts "C3MAP_BEGIN"; print File.read("/proc/self/maps"); puts "C3MAP_END"'
      : diagnosticArm === 'default64' || diagnosticArm === 'siphashtrace'
        ? 'p (0...100000).sum{|i|i*i}'
        : 'p (0...100000).sum{|i|i*i}; ' + hashWitness + 'puts "C3MAP_BEGIN"; print File.read("/proc/self/maps"); puts "C3MAP_END"';
    const rubyCommand = "ruby -e '" + program + "'";
    const replaySeed = ['seedreplay', 'seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace', 'siphashtrace'].includes(diagnosticArm) && (process.env.C3_REPLAY_FIRST_ONLY !== '1' || i === 0);
    const command = diagnosticArm === 'noaslr' && noAslrAvailable
      ? "setarch x86_64 -R " + rubyCommand
      : diagnosticArm === 'fixedseed'
        ? 'RUBY_HASH_SEED=1 ' + rubyCommand
      : replaySeed
        ? `C3_GETRANDOM_REPLAY_HEX=${process.env.C3_REPLAY_HEX} C3_GETRANDOM_REPLAY_FLAGS=${process.env.C3_REPLAY_FLAGS} C3_GETRANDOM_REPLAY_STATUS=/tmp/c3-replay-${i}.status ${rubyCommand}`
        : rubyCommand;
    const resultSuffix = ['seedcapture', 'seedreplay', 'seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace', 'siphashtrace'].includes(diagnosticArm)
      ? `; rc=$?; printf '\\nC3SEED_${i}='; if [ -r /tmp/c3-getrandom-${i}.log ]; then sed -n 's/^.* hex=//p' /tmp/c3-getrandom-${i}.log | tr -d '\\n'; fi; printf '\\n'; if [ -r /tmp/c3-replay-${i}.status ]; then printf 'C3REPLAYSTATUS_${i}='; cat /tmp/c3-replay-${i}.status; fi; printf 'RC=%s C3RES%s_%s\\n' "$rc" 'ULT' ${i}`
      : `; rc=$?; printf 'RC=%s C3RES%s_%s\\n' "$rc" 'ULT' ${i}`;
    const launchCommand = ['seedcapture', 'seedreplay', 'seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace', 'siphashtrace'].includes(diagnosticArm)
      ? `rm -f /tmp/c3-getrandom-${i}.log /tmp/c3-replay-${i}.status; LD_PRELOAD=/tmp/c3-getrandom.so C3_GETRANDOM_LOG=/tmp/c3-getrandom-${i}.log ${command}${resultSuffix}`
      : command + resultSuffix;
    await send(launchCommand);
    await marker('C3RESULT_' + i);
    const text = await page.evaluate((start) => window.serial.slice(start), offset);
    const rc = text.match(new RegExp('RC=(\\d+) C3RESULT_' + i));
    const pass = rc?.[1] === '0' && text.includes(expected);
    await send("printf 'C3TRACE_END%s_%s\\n' '' " + i);
    await marker('C3TRACE_END_' + i);
    await page.waitForFunction((index) => window.diagnostics.some((row) => row.invocation === index), i, { timeout: 30000 });
    const trace = await page.evaluate((index) => window.diagnostics.find((row) => row.invocation === index), i);
    assert.equal(trace.arm, diagnosticArm, 'trace arm matches matrix arm');
    assert.ok(trace.rubyBase, 'libruby mapping observed');
    if (diagnosticArm !== 'default64') {
      assert.ok(trace.rubyAnchorPc, 'ASLR-safe libruby anchor observed');
    }
    assert.equal(Object.values(trace.limitCounts).reduce((sum, counts) => sum + counts.calls, 0), trace.total, 'limit accounting covers every compiler call');
    const bug = text.match(/undefined optimized method: ([^\s\r\n]+)/)?.[1] ?? null;
    const hashWitnessValue = text.match(/C3_HASH_WITNESS=(-?\d+)/)?.[1] ?? null;
    const randomBytesMatch = text.match(new RegExp('(?:^|\\n)C3SEED_' + i + '=([0-9a-f\\n]*)'));
    const randomBytes = randomBytesMatch?.[1]?.replace(/\n/g, '') ?? null;
    const replayStatus = text.match(new RegExp('(?:^|\\n)C3REPLAYSTATUS_' + i + '=(matched|mismatch)'))?.[1] ?? null;
    const successMap = text.match(/C3MAP_BEGIN\n([\s\S]*?)\nC3MAP_END/);
    const crashMap = text.match(/\* Process memory map:\n([\s\S]*?)\n\n+Aborted/);
    const processMap = successMap?.[1] ?? crashMap?.[1] ?? null;
    const row = { invocation: i, pass, rc: rc ? Number(rc[1]) : null, applicationOutput: pass ? expected : null, bug, hashWitness: hashWitnessValue, randomBytes, replayStatus, text, processMap, trace };
    results.push(row);
    if (diagnosticArm === 'startuptrace' && i === 0) {
      const startupTrace = await page.evaluate(() => window.diagnostics.find((entry) => entry.invocation === -1));
      if (startupTrace) diagnostics.push(startupTrace);
    }
    diagnostics.push(trace);
    if (diagnosticArm === 'seedpairverify') {
      assert.equal(trace.offsetMode, offsetConfig.mode, 'pair verification mode reached the compiler worker');
      pairVerification.launches.push({
        invocation: i,
        mode: offsetConfig.mode,
        low: offsetConfig.low,
        high: offsetConfig.high,
        pass: row.pass,
        rc: row.rc,
        bug: row.bug,
        replayStatus: row.replayStatus,
        compilerCalls: trace.total,
      });
    }
    if (diagnosticArm === 'seedoffsetsearch') {
      assert.equal(trace.offsetMode, offsetConfig.mode, 'offset mode reached the compiler worker');
      if (offsetSearch.phase === 'inventory') {
        assert.ok(row.pass, 'all2 deterministic seed baseline passes');
        offsetSearch.pcs = trace.offsetInventory;
        assert.ok(offsetSearch.pcs.length > 0, 'all2 baseline collected libruby offsets');
        offsetSearch.low = 0;
        offsetSearch.high = offsetSearch.pcs.length;
        offsetConfig = { mode: 'library4', low: '', high: '' };
        offsetSearch.phase = 'library4';
      } else if (offsetSearch.phase === 'library4') {
        offsetSearch.moduleChecks.push({ mode: 'library4', pass: row.pass, rc: row.rc, bug: row.bug, invocation: i });
        if (row.pass) {
          offsetConfig = { mode: 'nonlibrary4', low: '', high: '' };
          offsetSearch.phase = 'nonlibrary4';
        } else {
          nextOffsetRange();
        }
      } else if (offsetSearch.phase === 'nonlibrary4') {
        offsetSearch.moduleChecks.push({ mode: 'nonlibrary4', pass: row.pass, rc: row.rc, bug: row.bug, invocation: i });
        if (row.pass) {
          offsetConfig = { mode: 'preanchor4', low: '', high: '' };
          offsetSearch.phase = 'preanchor4';
        } else {
          offsetSearch.moduleFailure = 'non-libruby after anchor; module-relative bisection needs a per-module runtime base anchor';
          offsetSearch.phase = 'nonlibrary-failure';
        }
      } else if (offsetSearch.phase === 'preanchor4') {
        offsetSearch.moduleChecks.push({ mode: 'preanchor4', pass: row.pass, rc: row.rc, bug: row.bug, invocation: i });
        if (!row.pass) offsetSearch.moduleFailure = 'pre-anchor compiler calls; module not yet normalized by the libruby anchor';
        offsetSearch.phase = row.pass ? 'no-single-module-confirmed' : 'preanchor-failure';
      } else if (offsetSearch.phase === 'range4') {
        offsetSearch.steps.push({
          lowIndex: offsetSearch.low,
          highIndex: offsetSearch.high,
          midIndex: offsetSearch.mid,
          testedLow: offsetConfig.low,
          testedHighExclusive: offsetConfig.high,
          pass: row.pass,
          rc: row.rc,
          bug: row.bug,
          invocation: i,
        });
        if (row.pass) offsetSearch.low = offsetSearch.mid;
        else offsetSearch.high = offsetSearch.mid;
        nextOffsetRange();
      } else if (offsetSearch.phase === 'exact4') {
        offsetSearch.exact4 = { pass: row.pass, rc: row.rc, bug: row.bug, invocation: i, offset: offsetSearch.candidate };
        if (row.pass) {
          offsetSearch.phase = 'candidate-not-confirmed';
        } else {
          offsetConfig = { mode: 'exact2', low: offsetSearch.candidate, high: '' };
          offsetSearch.phase = 'exact2';
        }
      } else if (offsetSearch.phase === 'exact2') {
        offsetSearch.exact2 = { pass: row.pass, rc: row.rc, bug: row.bug, invocation: i, offset: offsetSearch.candidate };
        offsetSearch.phase = row.pass ? 'confirmed-single-offset' : 'candidate-replay-inconsistent';
      }
    }
    await writeFile(resultDir + '/partial.json', JSON.stringify({
      startedAt,
      diagnosticArm,
      launchCount,
      detailedTrace,
      compilerSource: process.env.PREVIEW_SOURCE,
      compilerSha256: compiler,
      wafexBranchSource: process.env.WAFEX_BRANCH_SOURCE ?? null,
      wafexRunId: process.env.WAFEX_RUN_ID ?? null,
      compilerArtifactId: process.env.PREVIEW_ARTIFACT_ID ?? null,
      image,
      completedLaunches: results.length,
      pass: results.filter((entry) => entry.pass).length,
      fail: results.filter((entry) => !entry.pass).length,
      outcomes: results.map((entry) => ({
        invocation: entry.invocation,
        pass: entry.pass,
        rc: entry.rc,
        applicationOutput: entry.applicationOutput,
        bug: entry.bug,
        hashWitness: entry.hashWitness,
        randomBytes: entry.randomBytes,
        replayStatus: entry.replayStatus,
        rubyBase: entry.trace.rubyBase,
        compilerCalls: entry.trace.total,
        branchStageOverrideCount: entry.trace.branchStageOverrideCount ?? 0,
        limitCounts: entry.trace.limitCounts,
      })),
      offsetSearch: diagnosticArm === 'seedoffsetsearch' ? offsetSearch : undefined,
    }, null, 2) + '\n');
    console.log('RUBY_TRACE_CASE', i, pass, 'rc=' + row.rc, 'bug=' + (bug ?? '-'), 'compileCalls=' + trace.total, 'arm=' + trace.arm, 'rubyBase=0x' + trace.rubyBase);
    if (['seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace'].includes(diagnosticArm)) assert.equal(replayStatus, 'matched', 'each limit arm must replay the captured seed');
    if (diagnosticArm === 'seedoffsetsearch' && [
      'confirmed-single-offset', 'candidate-not-confirmed', 'candidate-replay-inconsistent',
      'nonlibrary-failure', 'preanchor-failure', 'no-single-module-confirmed',
    ].includes(offsetSearch.phase)) break;
  }

  if (diagnosticArm === 'default64') {
    await send("printf 'C3STDLIB_BEG%s\\n' 'IN'");
    await marker('C3STDLIB_BEGIN');
    const offset = await page.evaluate(() => window.serial.length);
    const smokeProgram = 'require "json"; require "zlib"; require "digest"; value = {"kind" => "startup", "items" => [1, 2, 3]}; raise unless JSON.parse(JSON.generate(value)) == value; raise unless Zlib.gunzip(Zlib.gzip("ruby")) == "ruby"; raise unless Digest::SHA256.hexdigest("ruby").size == 64; puts "C3_STDLIB_OK"';
    await send("ruby -v; version_rc=$?; ruby -e '" + smokeProgram + "'; smoke_rc=$?; printf 'C3STDLIB_RC=%s:%s\\n' \"$version_rc\" \"$smoke_rc\"; printf 'C3STDLIB_RES%s\\n' 'ULT'");
    await marker('C3STDLIB_RESULT');
    const text = await page.evaluate((start) => window.serial.slice(start), offset);
    const rc = text.match(/C3STDLIB_RC=(\d+):(\d+)/);
    assert.equal(rc?.[1], '0', 'ruby -v exits cleanly');
    assert.equal(rc?.[2], '0', 'JSON, zlib, and digest smoke exits cleanly');
    assert.match(text, /C3_STDLIB_OK/);
    const rubyVersion = text.match(/ruby 4\.0\.10[^\r\n]*/)?.[0] ?? null;
    assert.ok(rubyVersion, 'Ruby 4.0.10 version output is present');
    stdlibSmoke = {
      rubyVersion,
      output: text.match(/C3_STDLIB_OK/)?.[0] ?? null,
      versionExit: Number(rc[1]),
      smokeExit: Number(rc[2]),
    };
  }

  const compareInputs = (failed, good) => {
    const left = failed.trace.records
      .map((record, allIndex) => ({record, allIndex}))
      .filter(({record}) => record[16] === 'libruby');
    const right = good.trace.records
      .map((record, allIndex) => ({record, allIndex}))
      .filter(({record}) => record[16] === 'libruby');
    const fields = [0, 2, 3, 4, 5, 6, 13, 16, 17, 18, 19, 20, 22, 23, 24, 25, 26];
    const same = (a, b) => fields.every((field) => Object.is(a.record[field], b.record[field]));
    const count = Math.min(left.length, right.length);
    let index = 0;
    while (index < count && same(left[index], right[index])) index++;
    if (index < count) return { failedInvocation: failed.invocation, successfulInvocation: good.invocation, recordClass: 'libruby-input', differenceKind: 'compiler-input', index, failedTraceIndex: left[index].allIndex, successfulTraceIndex: right[index].allIndex, failed: left[index].record, successful: right[index].record, recordsComplete: failed.trace.recordsComplete && good.trace.recordsComplete };
    if (left.length !== right.length || !failed.trace.recordsComplete || !good.trace.recordsComplete)
      return { failedInvocation: failed.invocation, successfulInvocation: good.invocation, recordClass: 'libruby-input', differenceKind: 'compiler-input', index, failedRecords: left.length, successfulRecords: right.length, failedTotal: failed.trace.total, successfulTotal: good.trace.total, recordsComplete: false };
    return { failedInvocation: failed.invocation, successfulInvocation: good.invocation, recordClass: 'libruby-input', identical: true, records: left.length, recordsComplete: true };
  };
  const successful = results.find((row) => row.pass);
  firstDifferences = detailedTrace && successful
    ? results.filter((row) => !row.pass).map((row) => compareInputs(row, successful))
    : [];
  const stateTraceComparison = diagnosticArm === 'seedstatetrace' && results.length === 2
    ? (() => {
        const all2 = results[0].trace.stateTrace ?? [];
        const range4 = results[1].trace.stateTrace ?? [];
        const fields = ['rax', 'rbx', 'rcx', 'rdx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15', 'eflags'];
        const ignoredExpectedDifferences = [];
        const normalize = (value, mapText) => {
          if (value === null || value === undefined) return value;
          const address = BigInt(value);
          const lines = (mapText ?? '').split('\n');
          for (let index = 0; index < lines.length; index++) {
            const match = /^([0-9a-f]+)-([0-9a-f]+)\s+(\S+)\s+([0-9a-f]+)\s+\S+\s+\d+\s*(.*)$/.exec(lines[index]);
            if (!match) continue;
            const start = BigInt('0x' + match[1]);
            const end = BigInt('0x' + match[2]);
            if (address < start || address >= end) continue;
            const label = match[5] || `anonymous:${match[3]}:${(end - start).toString(16)}`;
            const offset = BigInt('0x' + match[4]) + address - start;
            return `${label}@0x${offset.toString(16)}`;
          }
          return value;
        };
        const count = Math.min(all2.length, range4.length);
        for (let index = 0; index < count; index++) {
          const left = all2[index], right = range4[index];
          if (left.relativePc !== right.relativePc)
            return {kind: 'pc-sequence', index, all2: left, range4: right, all2Count: all2.length, range4Count: range4.length};
          const a = left.beforeCompile, b = right.beforeCompile;
          if (!a || !b) {
            if (left.stateCapture !== right.stateCapture)
              return {kind: 'capture-availability', index, all2: left, range4: right};
            continue;
          }
          for (const field of fields) {
            const normalizedAll2 = normalize(a[field], results[0].processMap);
            const normalizedRange4 = normalize(b[field], results[1].processMap);
            if (normalizedAll2 !== normalizedRange4 && left.relativePc === '16a493' && field === 'rax') {
              ignoredExpectedDifferences.push({index, relativePc: left.relativePc, field, reason: 'process-local stack canary loaded at +0x16a485 is zeroed by xor eax,eax at +0x16a493'});
              continue;
            }
            if (normalizedAll2 !== normalizedRange4)
              return {kind: 'register-or-flags', index, relativePc: left.relativePc, field, all2: a[field], range4: b[field], normalizedAll2, normalizedRange4, all2State: a, range4State: b, ignoredExpectedDifferences};
          }
        }
        return {kind: 'no-raw-difference-in-overlap', compared: count, all2Count: all2.length, range4Count: range4.length, ignoredExpectedDifferences};
      })()
    : null;
  console.log('RUBY_TRACE_FIRST_DIFFERENCES', JSON.stringify(firstDifferences.map((row) => ({
    failedInvocation: row.failedInvocation,
    successfulInvocation: row.successfulInvocation,
    recordClass: row.recordClass,
    index: row.index,
    recordsComplete: row.recordsComplete,
    failed: row.failed ? { pc: row.failed[1], relativePc: row.failed[26], inputHash: row.failed[3], decoded: row.failed[8], moduleHash: row.failed[10], rawCompile: !row.failed[12] } : null,
    successful: row.successful ? { pc: row.successful[1], relativePc: row.successful[26], inputHash: row.successful[3], decoded: row.successful[8], moduleHash: row.successful[10], rawCompile: !row.successful[12] } : null,
  }))));
  await send("printf 'C3SHUTDOWN_REA%s\\n' 'DY'; exit");
  await marker('C3SHUTDOWN_READY');
  await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 90000 });
  const serial = await page.evaluate(() => window.serial);
  assert.match(serial, /C3SHUTDOWN_READY/);
  assert.match(serial, /WASYS_EXIT=0/);
  assert.match(serial, /reboot: Power down/);
  assert.doesNotMatch(serial.slice(-8192), /I\/O error, dev wda|failed to read inode meta block/);
  assert.equal(await page.locator('#stage').innerText(), 'Exited 0');
  assert.equal(shutdown?.compilerClosed, true);
  assert.equal(shutdown?.active, 0);
  assert.ok(shutdown?.installed > 0 && shutdown.installed === shutdown.released);
  await Promise.all(assetChecks);
  guestCleanExit = true;

  report = {
    startedAt,
    wasysCommit: process.env.GITHUB_SHA ?? null,
    diagnosticArm,
    launchCount,
    detailedTrace,
    compilerSource: process.env.PREVIEW_SOURCE,
    compilerSha256: compiler,
    wafexBranchSource: process.env.WAFEX_BRANCH_SOURCE ?? null,
    wafexRunId: process.env.WAFEX_RUN_ID ?? null,
    compilerArtifactId: process.env.PREVIEW_ARTIFACT_ID ?? null,
    image,
    shellMs,
    seedPreflight,
    armConfig: {
      instructionLimit: diagnosticArm === 'seedlimitmatrix' ? 'per launch [2,3,4,5,6,64]' : diagnosticArm === 'seedoffsetsearch' ? 'all2 baseline; 4 on selected range or module' : diagnosticArm === 'seedpairverify' ? 'all2 control; cap4 at libruby+0x1305fb only' : diagnosticArm === 'seedstatetrace' ? 'all2 control then cap4 on libruby+0x1305f9..+0x130669' : diagnosticArm === 'all1' ? 1 : diagnosticArm === 'all2_notail' ? 2 : diagnosticArm === 'pc1_16a4d6' ? '1 at libruby+0x16a4d6' : diagnosticArm === 'pc1_pair' ? '1 at libruby+0x16a4d6 and +0x394009' : diagnosticArm === 'pc1_three' ? '1 at libruby+0x16a4d6, +0x394009, and +0x394072' : diagnosticArm === 'pc1_four' ? '1 at libruby+0x16a4d6, +0x394009, +0x394072, and +0x18d099' : 64,
      tailChaining: !['all1', 'all2_notail', 'notail64', 'seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace'].includes(diagnosticArm),
      linkedMemo: ['nocache', 'seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace'].includes(diagnosticArm) ? 'bypassed' : diagnosticArm === 'all1' ? 'enabled but limit=1 bypasses entries' : 'enabled',
      aslr: diagnosticArm === 'noaslr' ? aslrPreflight : 'unchanged',
      rubyHashSeed: diagnosticArm === 'fixedseed' ? '1' : diagnosticArm === 'seedcapture' ? 'uncontrolled; getrandom bytes captured' : ['seedreplay', 'seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace', 'siphashtrace'].includes(diagnosticArm) ? 'captured 24-byte getrandom result replayed diagnostically' : 'uncontrolled',
      branchStage: diagnosticArm === 'nostage16a4d6' ? 'forced off at libruby+0x16a4d6' : 'unchanged',
    },
    addressEvidence: {
      distinctRubyBases: [...new Set(results.map((row) => row.trace.rubyBase).filter(Boolean))],
      failedRubyBases: results.filter((row) => !row.pass).map((row) => row.trace.rubyBase),
      successfulRubyBases: results.filter((row) => row.pass).map((row) => row.trace.rubyBase),
      rubyHashSeedBytesObserved: ['seedcapture', 'seedreplay', 'seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace', 'siphashtrace'].includes(diagnosticArm) && results.some((row) => row.randomBytes),
      hashWitnesses: results.map((row) => row.hashWitness).filter((value) => value !== null),
      fixedSeedHashWitnesses: diagnosticArm === 'fixedseed' ? results.map((row) => row.hashWitness).filter((value) => value !== null) : [],
    },
    outcomes: results.map(({ invocation, pass, rc, applicationOutput, bug, hashWitness, randomBytes, replayStatus, text, processMap, trace }) => ({ invocation, instructionCap: diagnosticArm === 'seedlimitmatrix' ? [2, 3, 4, 5, 6, 64][invocation] : null, pass, rc, applicationOutput, bug, hashWitness, randomBytes, replayStatus, outputTail: pass ? '' : text.slice(-6000), processMap, compilerCalls: trace.total })),
    firstDifferences,
    stateTraceComparison,
    offsetSearch,
    pairVerification,
    shutdown,
    stdlibSmoke,
    diagnostics: diagnosticsForReport(),
    guestCleanExit,
  };
  console.log('RUBY_TRACE_SUMMARY', JSON.stringify({
    arm: diagnosticArm,
    launches: launchCount,
    detailedTrace,
    pass: results.filter((row) => row.pass).length,
    fail: results.filter((row) => !row.pass).length,
    armConfig: report.armConfig,
    addressEvidence: report.addressEvidence,
    source: report.compilerSource,
    compiler,
    outcomes: report.outcomes.map(({ invocation, pass, rc, bug, hashWitness, randomBytes, replayStatus, compilerCalls, processMap }) => ({ invocation, pass, rc, bug, hashWitness, randomBytes, replayStatus, compilerCalls, mapChars: processMap?.length ?? 0 })),
    firstDifferences,
    stateTraceComparison,
    shutdown,
    stdlibSmoke,
    guestCleanExit,
    seedPreflight,
  }));
  if (diagnosticArm === 'seedoffsetsearch') assert.ok(offsetSearch.phase !== 'inventory' && offsetSearch.phase !== 'range4', 'offset search reached a terminal decision');
  else assert.equal(results.length, launchCount, 'all startup launches were observed');
} catch (error) {
  exitError = error;
  try {
    failureSnapshot = await page.evaluate(() => ({
      diagnostics: window.diagnostics,
      partialDiagnostics: window.c3PartialDiagnostics,
      guestSerialTail: window.serial.slice(-12000),
      stageText: document.querySelector('#stage')?.innerText ?? null,
    }));
  } catch {}
  try {
    const stageBeforeCleanup = await page.locator('#stage').innerText();
    if (stageBeforeCleanup === 'Running') {
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.press('Control+C');
      await page.keyboard.insertText('exit');
      await page.keyboard.press('Enter');
      await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 90000 });
      const serialAfterCleanup = await page.evaluate(() => window.serial);
      guestCleanExit = await page.locator('#stage').innerText() === 'Exited 0' &&
        serialAfterCleanup.includes('WASYS_EXIT=0') &&
        serialAfterCleanup.includes('reboot: Power down') &&
        shutdown?.compilerClosed === true && shutdown.active === 0 && shutdown.installed === shutdown.released;
    }
  } catch {}
  report ??= {
      startedAt,
      wasysCommit: process.env.GITHUB_SHA ?? null,
      diagnosticArm,
      launchCount,
      detailedTrace,
      compilerSource: process.env.PREVIEW_SOURCE,
      compilerSha256: compiler,
      wafexBranchSource: process.env.WAFEX_BRANCH_SOURCE ?? null,
      wafexRunId: process.env.WAFEX_RUN_ID ?? null,
      compilerArtifactId: process.env.PREVIEW_ARTIFACT_ID ?? null,
      image,
      armConfig: {
        instructionLimit: diagnosticArm === 'seedlimitmatrix' ? 'per launch [2,3,4,5,6,64]' : diagnosticArm === 'seedoffsetsearch' ? 'all2 baseline; 4 on selected range or module' : diagnosticArm === 'seedpairverify' ? 'all2 baseline, full tail interval cap4, then exact cap4 for each of 12 reached PCs' : diagnosticArm === 'seedstatetrace' ? 'all2 control then cap4 on libruby+0x1305f9..+0x130669' : diagnosticArm === 'all1' ? 1 : diagnosticArm === 'all2_notail' ? 2 : diagnosticArm === 'pc1_16a4d6' ? '1 at libruby+0x16a4d6' : diagnosticArm === 'pc1_pair' ? '1 at libruby+0x16a4d6 and +0x394009' : diagnosticArm === 'pc1_three' ? '1 at libruby+0x16a4d6, +0x394009, and +0x394072' : diagnosticArm === 'pc1_four' ? '1 at libruby+0x16a4d6, +0x394009, +0x394072, and +0x18d099' : 64,
        tailChaining: !['all1', 'all2_notail', 'notail64', 'seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace'].includes(diagnosticArm),
        linkedMemo: ['nocache', 'seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace'].includes(diagnosticArm) ? 'bypassed' : diagnosticArm === 'all1' ? 'enabled but limit=1 bypasses entries' : 'enabled',
        aslr: diagnosticArm === 'noaslr' ? aslrPreflight : 'unchanged',
        rubyHashSeed: diagnosticArm === 'fixedseed' ? '1' : diagnosticArm === 'seedcapture' ? 'uncontrolled; getrandom bytes captured' : ['seedreplay', 'seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace', 'siphashtrace'].includes(diagnosticArm) ? 'captured 24-byte getrandom result replayed diagnostically' : 'uncontrolled',
        branchStage: diagnosticArm === 'nostage16a4d6' ? 'forced off at libruby+0x16a4d6' : 'unchanged',
      },
      addressEvidence: {
        distinctRubyBases: [...new Set(results.map((row) => row.trace.rubyBase).filter(Boolean))],
        failedRubyBases: results.filter((row) => !row.pass).map((row) => row.trace.rubyBase),
        successfulRubyBases: results.filter((row) => row.pass).map((row) => row.trace.rubyBase),
        rubyHashSeedBytesObserved: ['seedcapture', 'seedreplay', 'seedlimitmatrix', 'seedoffsetsearch', 'seedpairverify', 'seedstatetrace', 'siphashtrace'].includes(diagnosticArm) && results.some((row) => row.randomBytes),
        hashWitnesses: results.map((row) => row.hashWitness).filter((value) => value !== null),
        fixedSeedHashWitnesses: diagnosticArm === 'fixedseed' ? results.map((row) => row.hashWitness).filter((value) => value !== null) : [],
      },
      outcomes: results.map(({ invocation, pass, rc, bug, randomBytes, replayStatus, text, processMap, trace }) => ({ invocation, instructionCap: diagnosticArm === 'seedlimitmatrix' ? [2, 3, 4, 5, 6, 64][invocation] : null, pass, rc, bug, randomBytes, replayStatus, outputTail: pass ? '' : text.slice(-6000), processMap, compilerCalls: trace?.total ?? 0 })),
      firstDifferences,
      stateTraceComparison: null,
      offsetSearch,
      pairVerification,
      diagnostics: [...diagnosticsForReport(), ...(failureSnapshot?.diagnostics ?? []), ...partialsForReport(failureSnapshot?.partialDiagnostics ?? [])],
      shutdown,
      stdlibSmoke,
      guestCleanExit,
      seedPreflight,
      guestSerialTail: failureSnapshot?.guestSerialTail ?? null,
      stageText: failureSnapshot?.stageText ?? null,
    };
  report.error = error?.stack ?? String(error);
  console.error('RUBY_TRACE_FAILURE', error?.stack ?? String(error));
} finally {
  try {
    await page.close();
    await ctx.close();
    await chrome.close();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    cleanupComplete = true;
  } catch (error) {
    if (!exitError) exitError = error;
  }
}
if (report) {
  report.guestCleanExit = guestCleanExit;
  report.cleanupComplete = cleanupComplete;
  await writeFile(resultDir + '/results.json', JSON.stringify(report, null, 2) + '\n');
}
if (exitError) process.exitCode = 1;
