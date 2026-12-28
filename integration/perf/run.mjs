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
  if (mode) {
    if (stock) return {jit:vm.stats().jit.compiled};
    const {calls, cold, linked, modules, stats, preRA} = vm.executionStats;
    return {jit:calls, cold:cold?.attempts ?? 0, coldCompiles:cold?.compileCalls ?? 0,
      hints:linked?.branchHintHits ?? 0, twoPage:linked?.twoPageHits ?? 0,
      moduleHits:modules?.hits ?? 0, moduleMisses:modules?.misses ?? 0,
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
  return {initrd, cpus:1, cmdline:'console=hvc0 rdinit=/init', jit:true,
    ...(stock ? {kernel} : {wafexRuntime:{kernel,compiler,mode}})};
}
const vm = await createKernel({
  ...await pairedOptions(),
  distro: resolve(directory, 'test.ext4'), memoryMiB: 512, net: false, vsock: false,
  extraImports: observer?.extraImports,
  log() {},
  onOutput(data) {
    const text = typeof data === 'string' ? data : decoder.decode(data, {stream: true});
    serial += text;
    if (cirUserland || cirUserlandPipeline || cirDiv || cirLaunch) noteUserlandOutput(text);
    if (!firstPrompt && /^\/ # /m.test(serial)) {
      firstPrompt = performance.now();
      counters = observer?.snapshot();
    }
  },
});
// This isolated diagnostic stops at the first prompt. Never emit acceptance rows.
const end = vm.exited.then(r=>({exit:r.code}),err=>({error:String(err).slice(0,200)}));
let terminal;
while (!firstPrompt && performance.now()-start < 6000) {
  terminal = await Promise.race([end,pause(40)]);
  if (terminal) break;
}
const e = vm.executionStats;
const record = {prompt:!!firstPrompt, ready:serial.includes('ALPINE_READY'),
  stats:e.preRA, terminal, attempted:e.cold.attempts, failures:e.cold.failureReasons,
  executed:e.stats.insnsExecuted};
if (firstPrompt) {
  vm.write("poweroff -f\n");
  record.shutdown = await Promise.race([end,pause(3500)]);
  if (record.shutdown) await vm.close();
}
process.stdout.write(JSON.stringify(record)+'\n',()=>process.exit(0));
