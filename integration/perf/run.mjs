// SPDX-License-Identifier: MIT
import {readFileSync, writeSync} from 'node:fs';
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
const mode = process.env.PAIR_MODE;
const stock = mode === 'upstream';
const isa = process.env.PAIR_ISA === '1';
const programs = ['copy', 'search'];
const fp = process.env.WASYS_FP === '1';
const cirUserland = process.env.CIR_USERLAND === '1';
const cirUserlandPipeline = process.env.CIR_USERLAND_PIPELINE === '1';
const cirLaunch = process.env.CIR_LAUNCH === '1';
const cirRemap = process.env.CIR_REMAP === '1';
const cirSimd = process.env.CIR_SIMD === '1';
const cirAlign = process.env.CIR_ALIGN === '1';
const cirDiv = process.env.CIR_DIV === '1';
const shortExec = process.env.WAFEX_SHORT_EXEC === '1';
if (cirRemap) programs.push('remap');
if (cirSimd) programs.push('cir-simd');
if (cirAlign) programs.push('align');
if (cirDiv) programs.unshift('div');
const div64 = process.env.WASYS_DIV64 === '1';
const bmi2 = process.env.WASYS_BMI2 === '1';
assert(!div64 || !fp, 'div64 cannot be combined with fp or fp64');
assert(!bmi2 || (!fp && !div64 && process.env.WASYS_FP64 !== '1'),
  'bmi2 cannot be combined with fp, fp64 or div64');
const fpLabel = process.env.WASYS_FP64 === '1' ? 'FP_F64' : 'FP_ONLY';
if (fp) programs.push('fp');
if (div64) programs.push('div64');
if (bmi2) programs.push('bmi2');
if (isa) programs.push('isa');
const baseline = programs.flatMap(p => readFileSync(resolve(directory, p + '.log'), 'utf8').trim().split('\n'));
const normalize = line => line.replace(/^DONE \d+ /, 'DONE ').replace(/ ns=(?:\d+|0x[\da-f]+) /, ' ')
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
let vm, linuxExit = null, exitBeforePrompt = false, stage = 'boot', shortProgress = null;

const compilerFailureNames = new Set([
  'invalid_memory','gate_throw','memo_copy_failed','invalid_cir3','invalid_source_length',
  'invalid_decoded_count','cir_too_large','stage_missing','cold_compile_throw',
  'jit_compile_throw','need_page','no_cold_ir','stage_throw','stage_rejected',
]);
function safeCounter(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function safeTriage(error) {
  let execution;
  try { execution = vm?.executionStats; } catch {}
  const cold = execution?.cold;
  const failures = Object.fromEntries(Object.entries(cold?.failureReasons ?? {})
    .filter(([name, value]) => compilerFailureNames.has(name) && safeCounter(value) > 0));
  const preRA = execution?.preRA;
  const preRACounts = preRA ? Object.fromEntries([
    'mode','cutoff','seen','exportHits','exportDeclines','totalRARuns',
    'totalFrontendDecodes','reuseStores','reuseHits','reuseRejects','reuseInvalidations',
  ].map(name => [name, safeCounter(preRA[name])]).filter(([, value]) => value !== null)) : null;
  const shortDiagnostic = shortExec ? {
    progress:shortProgress,
    cause:typeof error?.message === 'string' && error.message.startsWith('timeout waiting for SHORT_')
      ? 'wait_timeout' : typeof error?.message === 'string' && error.message.startsWith('CIR userland failed: SHORT_FAIL')
        ? 'guest_check' : error?.message === 'Linux exited during userland' ? 'linux_exit' : 'other',
    panic:serial.includes('Kernel panic - not syncing'),
    oops:serial.includes('Oops:'),
    kernelBug:serial.includes('BUG:'),
    oom:serial.includes('Out of memory:'),
    illegal:serial.includes('illegal instruction') || serial.includes('invalid opcode'),
    segfault:serial.includes('segfault at'),
    loader:serial.includes('error while loading shared libraries') || serial.includes('Error loading shared library'),
  } : undefined;
  return {
    stage, linuxExit, ...(shortDiagnostic ? {shortDiagnostic} : {}),
    errorCategory:exitBeforePrompt ? 'early_exit'
      : error instanceof WebAssembly.RuntimeError ? 'wasm_trap'
      : error?.code === 'ERR_ASSERTION' ? 'assertion' : 'runner_error',
    compiler:{
      category:!cold ? 'unavailable' : safeCounter(cold.compileThrows) > 0 ? 'compile_throw'
        : Object.keys(failures).length ? 'recorded_failure' : 'none_recorded',
      calls:safeCounter(execution?.calls), attempts:safeCounter(cold?.attempts),
      compiles:safeCounter(cold?.compileCalls), throws:safeCounter(cold?.compileThrows), failures,
    },
    preRA:preRACounts,
  };
}
function checkEarlyExit() {
  if (exitBeforePrompt) throw Error('Linux exited before the shell');
}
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

import {runLinkedPair} from './linked-run.mjs';
function compileCallCounts() {
  if (mode) {
    if (stock) return {jit:vm.stats().jit.compiled};
    const {calls, cold, linked, modules, moduleReuse, stats, preRA, pcShadow, pcReplay} = vm.executionStats;
    const counts = {};
    if (pcShadow) {
      for (const k of ['calls','matches','mismatches','samePCMatches']) counts['pc_'+k] = pcShadow[k];
    }
    if (pcReplay) {
      for (const k of ['hits','misses','derivedStores','evictions','capacityMisses'])
        counts['pcReplay_'+k] = pcReplay[k];
      counts.replayedOutputs = linked?.replayedOutputs ?? 0;
    }
    return {...counts, jit:calls, cold:cold?.attempts ?? 0, coldCompiles:cold?.compileCalls ?? 0,
      shortHits:linked?.shortHits ?? 0, moduleOutputs:linked?.moduleOutputs ?? 0, branchRequests:linked?.branchRequests ?? 0,
      shortOutputs:linked?.shortOutputs ?? 0, stepOutputs:linked?.stepOutputs ?? 0,
      linkedHits:linked?.hits ?? 0, evictions:linked?.capacityEvictions ?? 0,
      admissionRejects:linked?.admissionRejects ?? 0,
      hints:linked?.branchHintHits ?? 0, twoPage:linked?.twoPageHits ?? 0,
      moduleHits:moduleReuse?.hits ?? modules?.hits ?? 0,
      moduleMisses:moduleReuse?.misses ?? modules?.misses ?? 0,
      hostConstructs:moduleReuse?.constructs ?? 0, hostConstructMs:moduleReuse?.constructMs ?? 0,
      hostInstances:moduleReuse?.instantiations ?? 0, hostInstantiateMs:moduleReuse?.instantiateMs ?? 0,
      hostLookupMs:moduleReuse?.lookupMs ?? 0,
      promotions:stats.promotedEntries, irEvictions:stats.evictions,
      relocations:cold?.relocationHits ?? 0, shadowChecks:cold?.relocationShadowChecks ?? 0,
      ...(preRA ? {
        frontendDecodes:preRA.totalFrontendDecodes, raRuns:preRA.totalRARuns,
        preRAExportHits:preRA.exportHits, preRAExportDeclines:preRA.exportDeclines,
        sessionReuseStores:preRA.reuseStores, sessionReuseHits:preRA.reuseHits,
        sessionReuseRejects:preRA.reuseRejects, sessionInvalidations:preRA.reuseInvalidations,
      } : {})};
  }
  return {};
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

// Run the same external BusyBox applet in one shell loop. The shell waits
// for an acknowledgement between rounds so each counter delta has a boundary.
async function runCirLaunch(vm) {
  const setup = String.raw`__codex_cir_launch() {
  for __cir_round in A B C D; do
    __cir_result=$(printf 'ACACIA\nCEDAR\nMAPLE\n' | /bin/busybox cksum)
    __cir_status=$?
    if [ "$__cir_status" -eq 0 ] && [ "$__cir_result" = '${USERLAND_CHECKSUM}' ]; then
      printf 'CIR_LAUNCH_%s_OK %s\n' "$__cir_round" "$__cir_result"
    else
      printf 'CIR_LAUNCH_%s_FAIL status=%s result=%s\n' "$__cir_round" "$__cir_status" "$__cir_result"
      return 1
    fi
    if [ "$__cir_round" != D ]; then
      IFS= read -r __cir_ack && [ "$__cir_ack" = CIR_LAUNCH_NEXT ] || return 1
    fi
  done
}
printf 'CIR_LAUNCH_%s\n' READY`;
  for (const round of ['A', 'B', 'C', 'D'])
    assert(!setup.includes(`CIR_LAUNCH_${round}_OK ${USERLAND_CHECKSUM}`),
      'setup echo must not contain completion line');
  assert(!setup.includes('CIR_LAUNCH_READY'), 'setup echo must not contain ready line');
  const readyWaiter = armUserlandLine('CIR_LAUNCH_READY', 'CIR_LAUNCH_SETUP_FAIL', 10000);
  try {
    vm.write(`${setup}\n`);
  } catch (error) {
    readyWaiter.cancel();
    throw error;
  }
  await readyWaiter.promise;

  const results = [];
  for (const round of ['A', 'B', 'C', 'D']) {
    const marker = `CIR_LAUNCH_${round}_OK ${USERLAND_CHECKSUM}`;
    const failurePrefix = `CIR_LAUNCH_${round}_FAIL `;
    // Only the first write invokes the loop. Later writes release its read.
    const command = round === 'A' ? '__codex_cir_launch\n' : 'CIR_LAUNCH_NEXT\n';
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
      round, phase:round === 'A' ? 'first' : 'repeat',
      elapsedMs:Number((completion.receivedAt - started).toFixed(3)),
      checksum:USERLAND_CHECKSUM, exitStatus:0, correct:true,
      compileCalls:compileCallDelta(before, after),
    });
  }
  return results;
}

// Exercise real execve repeatedly in the guest; host acknowledgements occur
// only between batches. Each Python invocation must print the pinned version.
async function runShortExec(vm) {
  shortProgress = 'setup';
  const version = readFileSync(resolve(directory, 'python-version.txt'), 'utf8').trim();
  assert(/^Python 3[.]15[.][0-9]+$/.test(version), 'unexpected Python version');
  const setup = [
    '__short_exec() {',
    '  for n in 1 2 3 4 5 6 7 8 9 10 11 12; do',
    '    if [ "$1" = true ]; then',
    '      /bin/true || { printf "SHORT_FAIL %s %s\\n" "$1" "$n"; return 1; }',
    '    elif [ "$1" = python ]; then',
    '      __version=$(PATH=/opt/pybench/bin:/bin:/usr/bin LD_LIBRARY_PATH=/opt/pybench/lib python3 --version 2>&1) || { printf "SHORT_FAIL %s %s\\n" "$1" "$n"; return 1; }',
    '      [ "$__version" = "' + version + '" ] || { printf "SHORT_FAIL %s %s\\n" "$1" "$n"; return 1; }',
    '    else return 1; fi',
    '  done',
    '  printf "SHORT_%s_%s_OK\\n" "$1" "$2"',
    '}',
    'printf "SHORT_%s\\n" READY',
  ].join('\n');
  assert(!setup.includes('SHORT_READY'), 'setup echo must not satisfy the waiter');
  const ready = armUserlandLine('SHORT_READY', 'SHORT_FAIL ', 15000);
  try { vm.write(setup + '\n'); } catch (error) { ready.cancel(); throw error; }
  await ready.promise;
  const results = [];
  for (const [workload, round] of [['true','A'],['python','A'],['true','B'],['python','B']]) {
    shortProgress = workload + '-' + round;
    const marker = 'SHORT_' + workload + '_' + round + '_OK';
    const command = '__short_exec ' + workload + ' ' + round + '\n';
    assert(!command.includes(marker), 'command echo must not contain the marker');
    const before = compileCallCounts();
    const waiter = armUserlandLine(marker, 'SHORT_FAIL ', 45000);
    const start = performance.now();
    try { vm.write(command); } catch (error) { waiter.cancel(); throw error; }
    const completion = await waiter.promise;
    assert.equal(completion.line, marker);
    results.push({workload, round, count:12, correct:true, exitStatus:0,
      elapsedMs:Number((completion.receivedAt - start).toFixed(3)),
      compileCalls:compileCallDelta(before, compileCallCounts())});
  }
  return results;
}

// No host acknowledgements, sleeps or host-side iteration within the timed block.
async function runExecBatch(vm) {
  const setup = String.raw`__codex_batch() {
  for n in 1 2 3 4 5 6 7 8 9 10 11 12; do
    v=$(printf 'ACACIA\nCEDAR\nMAPLE\n' | /bin/busybox cksum)
    if [ "$?" -ne 0 ] || [ "$v" != '${USERLAND_CHECKSUM}' ]; then
      printf 'EXEC_BATCH_%s %s\n' FAIL "$n"
      return 1
    fi
  done
  printf 'EXEC_BATCH_%s 12\n' DONE
}
printf 'EXEC_BATCH_%s\n' READY`;
  const ready = armUserlandLine('EXEC_BATCH_READY', 'EXEC_BATCH_FAIL', 15000);
  vm.write(setup + '\n');
  await ready.promise;
  const done = armUserlandLine('EXEC_BATCH_DONE 12', 'EXEC_BATCH_FAIL', 45000);
  const before = compileCallCounts();
  const start = performance.now();
  vm.write('__codex_batch\n');
  const completion = await done.promise;
  return {count:12, elapsedMs:completion.receivedAt-start,
    compileCalls:compileCallDelta(before,compileCallCounts())};
}

const kernelPath = mode ? resolve('development', stock ? 'upstream32.wasm' : 'kernel32.wasm')
  : resolve(runtime,'kernel32.wasm');
const compilerPath = mode ? resolve('development', (process.env.PAIR_COMPILER || 'compiler') + '.wasm') : asset('compiler.wasm');
async function pairedOptions() {
  if (!mode) return {};
  assert(['upstream','jit','memo','hybrid'].includes(mode));
  const [kernel,compiler] = await Promise.all([WebAssembly.compile(readFileSync(kernelPath)),
    stock ? null : WebAssembly.compile(readFileSync(compilerPath))]);
  assert.equal(WebAssembly.Module.imports(kernel).some(i=>i.module==='wafex'), !stock);
  const initrd = readFileSync(asset('initramfs-alpine-rc.cpio'));
  const linkedPC = process.env.WAFEX_LINKED_PC ?? 'off';
  assert(['off','shadow','replay','replay-fast','replay-fast-hints','replay-indexed-hints','replay-offset-observe'].includes(linkedPC), 'unknown linked PC experiment');
  const linkedPCTiming = process.env.WAFEX_LINKED_TIMING === '1';
  const memoPolicy = process.env.WAFEX_MEMO_POLICY || undefined;
  assert(memoPolicy === undefined || (mode === 'memo' && ['large','reuse'].includes(memoPolicy)));
  const moduleReuse = process.env.WAFEX_MODULE_MODE || undefined;
  assert(moduleReuse === undefined || (mode === 'memo' && ['measure','ghost'].includes(moduleReuse)));
  assert(!linkedPCTiming || ['replay','replay-fast','replay-fast-hints','replay-indexed-hints','replay-offset-observe'].includes(linkedPC));
  assert(!stock || linkedPC === 'off', 'stock has no linked PC compiler');
  return {initrd, cpus:1, cmdline:'console=hvc0 rdinit=/init', jit:true,
    ...(stock ? {kernel} : {wafexRuntime:{kernel,compiler,mode,
      ...(linkedPC === 'off' ? {} : {linkedPC}),
      ...(linkedPCTiming ? {linkedPCTiming:true} : {}),
      ...(memoPolicy ? {memoPolicy} : {}), ...(moduleReuse ? {moduleReuse} : {})}})};
}
try {
vm = await createKernel({
  ...await pairedOptions(),
  distro: resolve(directory, 'test.ext4'), memoryMiB: 512, net: false, vsock: false,
  extraImports: observer?.extraImports,
  log() {},
  onOutput(data) {
    const text = typeof data === 'string' ? data : decoder.decode(data, {stream: true});
    serial += text;
    if (mode || shortExec || cirUserland || cirUserlandPipeline || cirDiv || cirLaunch) noteUserlandOutput(text);
    if (!firstPrompt && /^\/ # /m.test(serial)) {
      firstPrompt = performance.now();
      counters = observer?.snapshot();
    }
  },
});
  stage = 'shell_wait';
  // Observe once; polling the same pending promise with Promise.race would
  // retain one handler per poll. Rejections are classified without their text.
  vm.exited.then(result => {
    if (userlandWaiter) userlandWaiter.fail(new Error('Linux exited during userland'));
    if (!firstPrompt) exitBeforePrompt = true;
    const code = result?.code;
    linuxExit = {state:'exited', code:Number.isInteger(code) && code >= 0 && code <= 255 ? code : null};
  }, () => {
    if (userlandWaiter) userlandWaiter.fail(new Error('Linux exited during userland'));
    if (!firstPrompt) exitBeforePrompt = true;
    linuxExit = {state:'rejected', code:null};
  });
  while (!firstPrompt && !serial.includes('ALPINE_READY')) {
    checkEarlyExit();
    if (performance.now()-start > 60000) throw Error('no Alpine shell');
    await pause(50);
  }
  for (let i = 0; !firstPrompt && i < 100; ++i) {
    checkEarlyExit();
    await pause(50);
  }
  checkEarlyExit();
  if (observer) assert(counters?.singlePage.calls > 0, "compiler hook did not run");
  assert(firstPrompt, 'shell did not reach interactive prompt');
  stage = 'shell_ready';
  const shellCompiles = compileCallCounts();
  if (shortExec) stage = 'short_exec';
  const shortExecResults = shortExec ? await runShortExec(vm) : null;
  if (cirLaunch) stage = 'launch';
  const launch = cirLaunch ? await runCirLaunch(vm) : null;
  if (launch) {
    assert.deepEqual(launch.map(result => result.round), ['A', 'B', 'C', 'D']);
    assert(launch.every(result => result.exitStatus === 0 && result.correct &&
      result.checksum === USERLAND_CHECKSUM));
  }
  if (cirDiv) {
    stage = 'div';
    const waiter = armUserlandLine('CIR_DIV_DONE', 'CIR_DIV_FAIL');
    const before = performance.now();
    vm.write("/fixed-div && printf 'CIR_DIV_%s\\n' DONE || printf 'CIR_DIV_%s\\n' FAIL\n");
    await waiter.promise;
    assert(serial.replaceAll('\r', '').split('\n').includes('CIR_DIV_OK'));
    console.error('DIV and four wait statuses verified in', Math.round(performance.now()-before), 'ms');
  }
  if (cirUserland) stage = 'userland';
  const userland = cirUserland ? await runCirUserland(vm) : null;
  if (userland) {
    assert.deepEqual(userland.map(result => result.round), ['A', 'B']);
    assert(userland.every(result => result.exitStatus === 0 && result.correct &&
      result.checksum === USERLAND_CHECKSUM));
  }
  if (cirUserlandPipeline) stage = 'userland_pipeline';
  const userlandPipeline = cirUserlandPipeline ? await runCirUserlandPipeline(vm) : null;
  if (userlandPipeline) {
    assert.deepEqual(userlandPipeline.map(result => result.round), ['A', 'B']);
    assert(userlandPipeline.every(result => result.exitStatus === 0 && result.correct &&
      result.output === USERLAND_PIPELINE_RESULT));
  }
  stage = 'exec_batch';
  const batch = cirLaunch ? await runExecBatch(vm) : null;
  stage = 'linked_pair';
  const linkedPair = await runLinkedPair(vm, armUserlandLine, compileCallCounts, compileCallDelta);
  const linkedHash = sha(resolve(directory, 'linked-reloc'));
  stage = 'fixed_probes';
  vm.write(programs.filter(p => p !== 'div').map(p => '/fixed-' + p).join(' && ') + ' && echo PROBES_OK; sync; poweroff -f\n');
  stage = 'shutdown';
  const result = await vm.exited;
  stage = 'validate';
  const stockStats = stock ? vm.stats().jit : undefined;
  assert.equal(result.code, 0);
  if (stock) assert.equal((await vm.stop()).code,0);
  else await vm.close();
  const lines = serial.replaceAll('\r','').split('\n');
  assert(lines.includes('PROBES_OK') && serial.includes('reboot: Power down'));
  const actual = lines.filter(line => (isa && /^(GO|DONE) /.test(line)) || line.startsWith('FIXED_') || line.startsWith(fpLabel) ||
    (cirRemap && line.startsWith('CIR_REMAP_')) ||
    (cirAlign && line.startsWith('CIR_ALIGN_')) ||
    (cirDiv && line === 'CIR_DIV_OK') ||
    (cirSimd && line.startsWith('SSE2_LINUX '))
    || line.startsWith('DIV64 ') || line === 'DIV64_OK'
    || line.startsWith('BMI2 ') || line === 'BMI2_OK');
  assert.deepEqual(actual.map(normalize), baseline.map(normalize));
  const simdProbe = cirSimd ? actual.filter(line => line.startsWith('SSE2_LINUX ')) : [];
  if (cirSimd) {
    assert.equal(simdProbe.length, 2);
    assert.match(simdProbe[0], /^SSE2_LINUX phase=low iters=8 cycles=0x[0-9a-f]{16} checksum=0x0000000000001000 PASS$/);
    assert.match(simdProbe[1], /^SSE2_LINUX phase=steady iters=200001 cycles=0x[0-9a-f]{16} checksum=0x0000000000000ff8 PASS$/);
    // RDTSC is diagnostic only. The performance rows use Linux CLOCK_MONOTONIC.
  }
  const measurements = actual.filter(line => / ns=/.test(line)).map(line => {
    const [kind, ...fields] = line.split(' ');
    const entry = Object.fromEntries(fields.map(field => field.split('=')));
    assert(BigInt(entry.ns) > 0n);
    return {kind, ...entry};
  });
  const floats = measurements.filter(m => m.kind === fpLabel);
  const divisions = measurements.filter(m => m.kind === 'DIV64');
  const bmi = measurements.filter(m => m.kind === 'BMI2');
  assert.equal(measurements.length, bmi2 ? 52 : div64 ? 45 : fp ? 30 : 24);
  assert.equal(floats.length, fp ? 6 : 0);
  assert.equal(divisions.length, div64 ? 21 : 0);
  assert.equal(bmi.length, bmi2 ? 28 : 0);
  if (div64) {
    const expected = [
      ['0', '0x445c184cbca2ffa0', '0x0000000051455be0'],
      ['1', '0x156819ce261f34e0', '0xfffffffffff46740'],
      ['2', '0xbd85684bda12cb00', '0x0000000000004e20'],
    ];
    assert.deepEqual(divisions.map(m => [m.case, m.qsum, m.rsum]),
      expected.flatMap(([which, qsum, rsum]) =>
        ['warmup', '1', '2', '3', '4', '5', '6'].map(() => [which, qsum, rsum])));
    assert.deepEqual(divisions.map(m => [m.case, m.sample]),
      expected.flatMap(([which]) => ['warmup', '1', '2', '3', '4', '5', '6']
        .map(sample => [which, sample])));
  }
  if (bmi2) {
    const expected = [
      ['32-contig', '0x00000000dc2bec88', '0x00000000625788f4'],
      ['32-sparse', '0x00000000bd4e37f4', '0x000000000023c344'],
      ['64-contig', '0x03cdfc8d1b005e38', '0x00000001e8464adc'],
      ['64-sparse', '0x0df91a38f1973170', '0x0000000001e65fdc'],
    ];
    assert.deepEqual(bmi.map(m => [m.case, m.pdep, m.pext]),
      expected.flatMap(([which, pdep, pext]) =>
        ['warmup', '1', '2', '3', '4', '5', '6'].map(() => [which, pdep, pext])));
    assert.deepEqual(bmi.map(m => [m.case, m.sample]),
      expected.flatMap(([which]) => ['warmup', '1', '2', '3', '4', '5', '6']
        .map(sample => [which, sample])));
  }
  let isaSamples;
  if (isa) {
    isaSamples = {};
    const log = actual.filter(l=>/^(GO|DONE) /.test(l));
    assert.equal(log.length, 442);
    for(let i=0;i<log.length;i+=2) {
      const [,label,index] = log[i].split(' ');
      const [,ns] = log[i+1].split(' ');
      const seq = isaSamples[label] ??= [];
      assert.equal(Number(index),seq.length);
      assert(Number(ns)>0);
      seq.push(Number(ns));
    }
    assert.equal(Object.keys(isaSamples).length,13);
  }
  const execution = stock ? stockStats : vm.executionStats;
  if (stock) assert(execution.enabled && execution.compiled > 0 && execution.failed === 0);
  if (mode && !stock) {
    assert.equal(execution.mode, mode);
    assert(execution.calls > 0);
    assert.equal(execution.stats.rollbackFailed,0);
    assert.equal(execution.stats.registerWhileBusyViolations,0);
    assert.equal(execution.stats.fixtureCirExports,0);
    assert.equal(execution.stats.insnsExecuted > 0, mode === 'hybrid');
    if (mode === 'hybrid') assert(execution.stats.realFexCirExports > 0 && execution.stats.promotedEntries > 0);
  }
  const {active, installed, released} = stock ? {} : vm.slotStats;
  if (!stock) assert(active === 0 && installed > 0 && installed === released && vm.compilerClosedClean);
  // Each Linux boot runs in a fresh Node process on the same Ubuntu runner.
  const {maxRSS, userCPUTime, systemCPUTime} = process.resourceUsage();
  console.log(JSON.stringify({name, node:process.version,
    resources:{peakKiB:maxRSS, userUs:userCPUTime, systemUs:systemCPUTime},
    linkedPair, linkedHash,
    ...(shortExecResults ? {shortExec:shortExecResults,
      pythonFixture:sha(resolve(directory, 'python-fixture.sha256')),
      pythonImage:readFileSync(resolve(directory, 'python-image.txt'), 'utf8').trim()} : {}),
    ...(launch ? {launch, batch} : {}),
    ...(userland ? {userland} : {}),
    ...(userlandPipeline ? {userlandPipeline} : {}),
    ...(cirSimd ? {simdProbe} : {}),
    ...(cirAlign ? {alignment:actual.find(line => line.startsWith('CIR_ALIGN_'))} : {}),
    ...(cirDiv ? {division:actual.find(line => line.startsWith('CIR_DIV_'))} : {}),
    ...(cirRemap ? {remap:actual.find(line => line.startsWith('CIR_REMAP_OK '))} : {}),
    mode, execution, shellCompiles, isaSamples, kernel:sha(kernelPath), compiler:stock ? null : sha(compilerPath),
    executables:programs.map(p=>sha(resolve(directory,p))), promptMs:firstPrompt-start,
    counters, measurements:measurements.filter(m => m.kind !== fpLabel), floats,
    active, installed, released, exit:result.code, closed:true}));
} catch (error) {
  // No guest output, exception messages, request bytes or Pre-RA recent blocks.
  try { writeSync(2, 'Linux benchmark failed ' + JSON.stringify(safeTriage(error)) + '\n'); } catch {}
  process.exit(1);
}
