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
const div64 = process.env.WASYS_DIV64 === '1';
const bmi2 = process.env.WASYS_BMI2 === '1';
assert(!div64 || !fp, 'div64 cannot be combined with fp or fp64');
assert(!bmi2 || (!fp && !div64 && process.env.WASYS_FP64 !== '1'),
  'bmi2 cannot be combined with fp, fp64 or div64');
const fpLabel = process.env.WASYS_FP64 === '1' ? 'FP_F64' : 'FP_ONLY';
if (fp) programs.push('fp');
if (div64) programs.push('div64');
if (bmi2) programs.push('bmi2');
const baseline = programs.flatMap(p => readFileSync(resolve(directory, p + '.log'), 'utf8').trim().split('\n'));
const normalize = line => line.replace(/ ns=(?:\d+|0x[\da-f]+) /, ' ');
const base = 'https://github.com/wasys-dev/wasys/releases/download/v0.1.0/';
globalThis.fetch = async input => {
  assert(String(input).startsWith(base));
  const file = String(input).slice(base.length);
  assert(['compiler.wasm', 'kernel32.wasm', 'initramfs-alpine-rc.cpio'].includes(file));
  return new Response(readFileSync(asset(file)));
};
const observer = process.env.WASYS_OBSERVE_COMPILE === '1' ? observeCompiler() : null;
let counters;
const start = performance.now();
let serial = '';
let firstPrompt;
const decoder = new TextDecoder();
const vm = await createKernel({
  distro: resolve(directory, 'test.ext4'), memoryMiB: 512, net: false, vsock: false,
  extraImports: observer?.extraImports,
  log() {},
  onOutput(data) {
    serial += typeof data === 'string' ? data : decoder.decode(data, {stream: true});
    if (!firstPrompt && /^\/ # /m.test(serial)) {
      firstPrompt = performance.now();
      counters = observer?.snapshot();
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
  vm.write(programs.map(p => '/fixed-' + p).join(' && ') + ' && echo PROBES_OK; sync; poweroff -f\n');
  const result = await vm.exited;
  assert.equal(result.code, 0);
  await vm.close();
  const lines = serial.replaceAll('\r','').split('\n');
  assert(lines.includes('PROBES_OK') && serial.includes('reboot: Power down'));
  const actual = lines.filter(line => line.startsWith('FIXED_') || line.startsWith(fpLabel)
    || line.startsWith('DIV64 ') || line === 'DIV64_OK'
    || line.startsWith('BMI2 ') || line === 'BMI2_OK');
  assert.deepEqual(actual.map(normalize), baseline.map(normalize));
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
  const {active, installed, released} = vm.slotStats;
  assert(active === 0 && installed > 0 && installed === released && vm.compilerClosedClean);
  console.log(JSON.stringify({name, node:process.version,
    kernel:sha(resolve(runtime, 'kernel32.wasm')), compiler:sha(asset('compiler.wasm')),
    executables:programs.map(p=>sha(resolve(directory,p))), promptMs:firstPrompt-start,
    counters, measurements:measurements.filter(m => m.kind !== fpLabel), floats,
    active, installed, released, exit:result.code, closed:true}));
} catch (err) {
  console.error(serial.slice(-1700));
  throw err;
}
