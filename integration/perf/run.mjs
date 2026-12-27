// SPDX-License-Identifier: MIT
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {setTimeout as pause} from 'node:timers/promises';
import {createKernel} from 'wasys/unkernel';

const [runtime, directory, name] = process.argv.slice(2);
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const programs = ['copy', 'search'];
const baseline = programs.flatMap(p => readFileSync(resolve(directory, p + '.log'), 'utf8').trim().split('\n'));
const normalize = line => line.replace(/ ns=\d+ /, ' ');
const base = 'https://github.com/wasys-dev/wasys/releases/download/v0.1.0/';
globalThis.fetch = async input => {
  assert(String(input).startsWith(base));
  const file = String(input).slice(base.length);
  assert(['compiler.wasm', 'kernel32.wasm', 'initramfs-alpine-rc.cpio'].includes(file));
  return new Response(readFileSync(resolve(runtime, file)));
};
const start = performance.now();
let serial = '';
let firstPrompt;
const decoder = new TextDecoder();
const vm = await createKernel({
  distro: resolve(directory, 'test.ext4'), memoryMiB: 512, net: false, vsock: false,
  log() {},
  onOutput(data) {
    serial += typeof data === 'string' ? data : decoder.decode(data, {stream: true});
    if (!firstPrompt && /^\/ # /m.test(serial)) firstPrompt = performance.now();
  },
});
try {
  while (!firstPrompt && !serial.includes('ALPINE_READY')) {
    if (performance.now()-start > 60000) throw Error('no Alpine shell');
    await pause(50);
  }
  for (let i = 0; !firstPrompt && i < 100; ++i) await pause(50);
  assert(firstPrompt, 'shell did not reach interactive prompt');
  vm.write('/fixed-copy && /fixed-search && echo PROBES_OK; sync; poweroff -f\n');
  const result = await vm.exited;
  assert.equal(result.code, 0);
  await vm.close();
  const lines = serial.replaceAll('\r','').split('\n');
  assert(lines.includes('PROBES_OK') && serial.includes('reboot: Power down'));
  const actual = lines.filter(line => line.startsWith('FIXED_'));
  assert.deepEqual(actual.map(normalize), baseline.map(normalize));
  const measurements = actual.filter(line => / ns=/.test(line)).map(line => {
    const [kind, ...fields] = line.split(' ');
    const entry = Object.fromEntries(fields.map(field => field.split('=')));
    assert(BigInt(entry.ns) > 0n);
    return {kind, ...entry};
  });
  assert.equal(measurements.length, 24);
  const {active, installed, released} = vm.slotStats;
  assert(active === 0 && installed > 0 && installed === released && vm.compilerClosedClean);
  console.log(JSON.stringify({name, node:process.version,
    kernel:sha(resolve(runtime, 'kernel32.wasm')), compiler:sha(resolve(runtime, 'compiler.wasm')),
    executables:programs.map(p=>sha(resolve(directory,p))), promptMs:firstPrompt-start,
    measurements, active, installed, released, exit:result.code, closed:true}));
} catch (err) {
  console.error(serial.slice(-1700));
  throw err;
}
