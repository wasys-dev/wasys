// SPDX-License-Identifier: MIT
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {setTimeout as pause} from 'node:timers/promises';
import {observeCompiler} from './observed-compiler.mjs';
import {createKernel} from 'wasys/unkernel';

const [runtime, directory, name] = process.argv.slice(2);
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
assert(['base', 'candidate'].includes(name));
const asset = file => file === 'compiler.wasm' && process.env.WASYS_COMPILER_PAIR === '1'
  ? resolve(name + '.wasm') : resolve(runtime, file);
const programs = ['copy', 'search'];
const fp = process.env.WASYS_FP === '1';
const cirUserland = process.env.CIR_USERLAND === '1';
const cirUserlandPipeline = process.env.CIR_USERLAND_PIPELINE === '1';
const cirRemap = process.env.CIR_REMAP === '1';
const cirSimd = process.env.CIR_SIMD === '1';
const cirAlign = process.env.CIR_ALIGN === '1';
const cirDiv = process.env.CIR_DIV === '1';
const fpLabel = process.env.WASYS_FP64 === '1' ? 'FP_F64' : 'FP_ONLY';
if (fp) programs.push('fp');
if (cirRemap) programs.push('remap');
if (cirSimd) programs.push('cir-simd');
if (cirAlign) programs.push('align');
if (cirDiv) programs.unshift('div');
const baseline = programs.flatMap(p => readFileSync(resolve(directory, p + '.log'), 'utf8').trim().split('\n'));
const normalize = line => line.replace(/ ns=(?:\d+|0x[\da-f]+) /, ' ')
  .replace(/ cycles=0x[0-9a-f]+ /, ' cycles=RDTSC_DIAGNOSTIC ');
const base = 'https://github.com/wasys-dev/wasys/releases/download/v0.1.0/';
globalThis.fetch = async input => {
  assert(String(input).startsWith(base));
  const file = String(input).slice(base.length);
  assert(['compiler.wasm', 'kernel32.wasm', 'initramfs-alpine-rc.cpio'].includes(file));
  return new Response(readFileSync(asset(file)));
};
const observeCompile = process.env.WASYS_OBSERVE_COMPILE === '1';
const observer = observeCompile ? observeCompiler() : null;
let counters;
const start = performance.now();
let serial = '';
let firstPrompt;
const decoder = new TextDecoder();
let userlandLineBuffer = '';
let userlandWaiter;
const USERLAND_CHECKSUM = '3186295498 19';
const USERLAND_TIMEOUT_MS = 15000;
const USERLAND_PIPELINE_RESULT = '8:58:birch,oak,pine,maple,acacia,cedar,acacia,acacia';
const USERLAND_PIPELINE_TIMEOUT_MS = 30000;

function armUserlandLine(marker, failurePrefix, timeoutMs = USERLAND_TIMEOUT_MS) {
  assert(!userlandWaiter, 'another userland completion is already pending');
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  let timer;
  const waiter = {
    finish(line) {
      clearTimeout(timer);
      userlandWaiter = undefined;
      resolvePromise({line, receivedAt: performance.now()});
    },
    fail(error) {
      clearTimeout(timer);
      userlandWaiter = undefined;
      rejectPromise(error);
    },
  };
  userlandWaiter = {marker, failurePrefix, ...waiter};
  timer = setTimeout(() => {
    if (userlandWaiter?.marker === marker) {
      userlandWaiter = undefined;
      rejectPromise(new Error(`timeout waiting for ${marker}`));
    }
  }, timeoutMs);
  return {
    promise,
    cancel() {
      if (userlandWaiter?.marker === marker) {
        clearTimeout(timer);
        userlandWaiter = undefined;
      }
    },
  };
}

function noteUserlandOutput(text) {
  userlandLineBuffer += text.replaceAll('\r', '');
  for (;;) {
    const newline = userlandLineBuffer.indexOf('\n');
    if (newline < 0) return;
    const line = userlandLineBuffer.slice(0, newline);
    userlandLineBuffer = userlandLineBuffer.slice(newline + 1);
    if (!userlandWaiter) continue;
    if (line === userlandWaiter.marker) {
      userlandWaiter.finish(line);
    } else if (line.startsWith(userlandWaiter.failurePrefix)) {
      userlandWaiter.fail(new Error(`CIR userland failed: ${line}`));
    }
  }
}

function compileCallCounts() {
  if (process.env.CIR_MODE === 'original') {
    assert(!globalThis.cirMetrics, 'unexpected experimental compiler instrumentation');
    return {};
  }
  const {bridge, sdk} = globalThis.cirMetrics();
  return {jit: sdk.calls, trial: bridge.compileCalls, hits: bridge.hits};
}

function compileCallDelta(before, after) {
  return Object.fromEntries(Object.keys(before).map(key => [key, after[key] - before[key]]));
}

async function runCirUserland(vm) {
  const setup = String.raw`__codex_cir_userland_round() {
  __cir_result=$(
    (
      printf '%s\n' 'cedar 009' 'birch 004' 'acacia 002' 'birch 001' \
        'maple 007' 'acacia 003' 'pine 005' 'cedar 001' 'acacia 010' \
        'cedar 002' 'acacia 008' 'acacia 011' 'oak 004'
    ) |
    LC_ALL=C sort |
    LC_ALL=C grep -E '^(acacia|cedar|maple) ' |
    cut -d ' ' -f 1 |
    uniq |
    LC_ALL=C tr '[:lower:]' '[:upper:]' |
    cksum
  )
  __cir_status=$?
  if [ "$__cir_status" -eq 0 ] && [ "$__cir_result" = '${USERLAND_CHECKSUM}' ]; then
    printf 'CIR_USERLAND_%s_OK %s\n' "$1" "$__cir_result"
  else
    printf 'CIR_USERLAND_%s_FAIL status=%s result=%s\n' "$1" "$__cir_status" "$__cir_result"
  fi
}
printf 'CIR_USERLAND_%s\n' READY`;
  assert(!setup.includes('CIR_USERLAND_READY'), 'setup echo must not contain completion line');
  const readyMarker = 'CIR_USERLAND_READY';
  const readyWaiter = armUserlandLine(readyMarker, 'CIR_USERLAND_SETUP_FAIL', 10000);
  try {
    vm.write(`${setup}\n`);
  } catch (error) {
    readyWaiter.cancel();
    throw error;
  }
  await readyWaiter.promise;

  const results = [];
  for (const round of ['A', 'B']) {
    const marker = `CIR_USERLAND_${round}_OK ${USERLAND_CHECKSUM}`;
    const failurePrefix = `CIR_USERLAND_${round}_FAIL `;
    const command = `__codex_cir_userland_round ${round}\n`;
    assert(!command.includes(marker), 'command echo must not contain completion line');
    const before = compileCallCounts();
    const waiter = armUserlandLine(marker, failurePrefix);
    const started = performance.now();
    try {
      vm.write(command);
    } catch (error) {
      waiter.cancel();
      throw error;
    }
    const completion = await waiter.promise;
    const after = compileCallCounts();
    results.push({
      round,
      elapsedMs: Number((completion.receivedAt - started).toFixed(3)),
      checksum: USERLAND_CHECKSUM,
      exitStatus: 0,
      correct: true,
      compileCalls: compileCallDelta(before, after),
    });
  }
  return results;
}

async function runCirUserlandPipeline(vm) {
  const setup = String.raw`__codex_cir_userland_pipeline_round() {
  __cir_result=$(
    (
      printf '%s\n' 'cedar 009 west' 'cedar 009 west' 'birch 004 east' \
        'acacia 002 north' 'birch 001 west' 'maple 007 south' 'acacia 003 east' \
        'pine 005 north' 'cedar 001 south' 'acacia 010 west' 'cedar 002 east' \
        'acacia 008 south' 'acacia 011 north' 'oak 004 west'
    ) |
    LC_ALL=C awk '$2 + 0 >= 4 { printf "%02d %s\n", $2, $1 }' |
    LC_ALL=C sort -k1,1n -k2,2 |
    LC_ALL=C uniq |
    LC_ALL=C awk '{ total += $1; names = names (NR == 1 ? "" : ",") $2 } END { printf "%d:%d:%s\n", NR, total, names }'
  )
  __cir_status=$?
  if [ "$__cir_status" -eq 0 ] && [ "$__cir_result" = '${USERLAND_PIPELINE_RESULT}' ]; then
    printf 'CIR_USERLAND_PIPE_%s_OK %s\n' "$1" "$__cir_result"
  else
    printf 'CIR_USERLAND_PIPE_%s_FAIL status=%s result=%s\n' "$1" "$__cir_status" "$__cir_result"
  fi
}
printf 'CIR_USERLAND_PIPE_%s\n' READY`;
  const readyMarker = 'CIR_USERLAND_PIPE_READY';
  const readyWaiter = armUserlandLine(readyMarker, 'CIR_USERLAND_PIPE_SETUP_FAIL', 10000);
  try {
    vm.write(`${setup}\n`);
  } catch (error) {
    readyWaiter.cancel();
    throw error;
  }
  await readyWaiter.promise;

  const results = [];
  for (const round of ['A', 'B']) {
    const marker = `CIR_USERLAND_PIPE_${round}_OK ${USERLAND_PIPELINE_RESULT}`;
    const failurePrefix = `CIR_USERLAND_PIPE_${round}_FAIL `;
    const command = `__codex_cir_userland_pipeline_round ${round}\n`;
    assert(!command.includes(marker), 'command echo must not contain completion line');
    const before = compileCallCounts();
    const waiter = armUserlandLine(marker, failurePrefix, USERLAND_PIPELINE_TIMEOUT_MS);
    const started = performance.now();
    try {
      vm.write(command);
    } catch (error) {
      waiter.cancel();
      throw error;
    }
    const completion = await waiter.promise;
    const after = compileCallCounts();
    results.push({
      round,
      elapsedMs:Number((completion.receivedAt - started).toFixed(3)),
      output:USERLAND_PIPELINE_RESULT,
      exitStatus:0,
      correct:true,
      compileCalls:compileCallDelta(before, after),
    });
  }
  return results;
}

const vm = await createKernel({
  distro: resolve(directory, 'test.ext4'), memoryMiB: 512, net: false, vsock: false,
  extraImports: observer?.extraImports,
  log() {},
  onOutput(data) {
    const text = typeof data === 'string' ? data : decoder.decode(data, {stream: true});
    serial += text;
    if (cirUserland || cirUserlandPipeline || cirDiv) noteUserlandOutput(text);
    if (!firstPrompt && /^\/ # /m.test(serial)) {
      firstPrompt = performance.now();
      counters = globalThis.cirMetrics?.() ?? observer?.snapshot();
    }
  },
});
try {
  while (!firstPrompt && !serial.includes('ALPINE_READY')) {
    if (performance.now()-start > 60000) throw Error('no Alpine shell');
    await pause(50);
  }
  for (let i = 0; !firstPrompt && i < 100; ++i) await pause(50);
  if (observer) assert(counters?.singlePage.calls > 0, "compiler hook did not run");
  assert(firstPrompt, 'shell did not reach interactive prompt');
  if (cirDiv) {
    const waiter = armUserlandLine('CIR_DIV_DONE', 'CIR_DIV_FAIL');
    const before = performance.now();
    vm.write("/fixed-div && printf 'CIR_DIV_%s\\n' DONE || printf 'CIR_DIV_%s\\n' FAIL\n");
    await waiter.promise;
    assert(serial.replaceAll('\r', '').split('\n').includes('CIR_DIV_OK'));
    console.error('DIV and four wait statuses verified in', Math.round(performance.now()-before), 'ms');
  }
  const userland = cirUserland ? await runCirUserland(vm) : null;
  if (userland) {
    assert.deepEqual(userland.map(result => result.round), ['A', 'B']);
    assert(userland.every(result => result.exitStatus === 0 && result.correct &&
      result.checksum === USERLAND_CHECKSUM));
  }
  const userlandPipeline = cirUserlandPipeline ? await runCirUserlandPipeline(vm) : null;
  if (userlandPipeline) {
    assert.deepEqual(userlandPipeline.map(result => result.round), ['A', 'B']);
    assert(userlandPipeline.every(result => result.exitStatus === 0 && result.correct &&
      result.output === USERLAND_PIPELINE_RESULT));
  }
  vm.write(programs.filter(p => p !== 'div').map(p => '/fixed-' + p).join(' && ') + ' && echo PROBES_OK; sync; poweroff -f\n');
  const result = await vm.exited;
  assert.equal(result.code, 0);
  await vm.close();
  const lines = serial.replaceAll('\r','').split('\n');
  assert(lines.includes('PROBES_OK') && serial.includes('reboot: Power down'));
  const actual = lines.filter(line => line.startsWith('FIXED_') || line.startsWith(fpLabel) ||
    (cirRemap && line.startsWith('CIR_REMAP_')) ||
    (cirAlign && line.startsWith('CIR_ALIGN_')) ||
    (cirDiv && line === 'CIR_DIV_OK') ||
    (cirSimd && line.startsWith('SSE2_LINUX ')));
  assert.deepEqual(actual.map(normalize), baseline.map(normalize));
  const simdProbe = cirSimd ? actual.filter(line => line.startsWith('SSE2_LINUX ')) : [];
  if (cirSimd) {
    assert.equal(simdProbe.length, 2);
    assert.match(simdProbe[0], /^SSE2_LINUX phase=low iters=8 cycles=0x[0-9a-f]{16} checksum=0x0000000000001000 PASS$/);
    assert.match(simdProbe[1], /^SSE2_LINUX phase=steady iters=200001 cycles=0x[0-9a-f]{16} checksum=0x0000000000000ff8 PASS$/);
    // Only the CIR experiment routes RDTSC to the host monotonic nanosecond clock.
  }
  const measurements = actual.filter(line => / ns=/.test(line)).map(line => {
    const [kind, ...fields] = line.split(' ');
    const entry = Object.fromEntries(fields.map(field => field.split('=')));
    assert(BigInt(entry.ns) > 0n);
    return {kind, ...entry};
  });
  const floats = measurements.filter(m => m.kind === fpLabel);
  assert.equal(measurements.length, fp ? 30 : 24);
  assert.equal(floats.length, fp ? 6 : 0);
  const {active, installed, released} = vm.slotStats;
  assert(active === 0 && installed > 0 && installed === released && vm.compilerClosedClean);
  // Each Linux boot runs in a fresh Node process on the same Ubuntu runner.
  const {maxRSS, userCPUTime, systemCPUTime} = process.resourceUsage();
  console.log(JSON.stringify({name, node:process.version, cir:globalThis.cirFinal,
    resources:{peakKiB:maxRSS, userUs:userCPUTime, systemUs:systemCPUTime},
    ...(userland ? {userland} : {}),
    ...(userlandPipeline ? {userlandPipeline} : {}),
    ...(cirSimd ? {simdProbe} : {}),
    ...(cirAlign ? {alignment:actual.find(line => line.startsWith('CIR_ALIGN_'))} : {}),
    ...(cirDiv ? {division:actual.find(line => line.startsWith('CIR_DIV_'))} : {}),
    ...(cirRemap ? {remap:actual.find(line => line.startsWith('CIR_REMAP_OK '))} : {}),
    kernel:sha(resolve(runtime, 'kernel32.wasm')), compiler:sha(asset('compiler.wasm')),
    executables:programs.map(p=>sha(resolve(directory,p))), promptMs:firstPrompt-start,
    counters, measurements:measurements.filter(m => m.kind !== fpLabel), floats,
    active, installed, released, exit:result.code, closed:true}));
} catch (err) {
  const end = globalThis.cirMetrics?.();
  console.error('failure context', {elapsedMs:performance.now()-start, calls:end?.sdk?.calls,
    compilerMs:end?.sdk?.ms, attempts:end?.bridge?.attempts, cpu:process.cpuUsage()});
  console.error(serial.slice(-1700));
  throw err;
}
