// SPDX-License-Identifier: MIT
import { inspectFrame } from './assert-frame.mjs';
import { createKernel } from '@wasys-dev/wasys/unkernel';
import { writeFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const script = process.argv[2] === 'gimp-script';
const candidate = script || process.argv[2] === 'gimp-fixed';
const app = candidate ? 'gimp' : process.argv[2];
if (!['x11', 'gimp', 'blender'].includes(app)) throw Error('Choose an application');
const start = Date.now();
const samples = new Map();
let phase = () => ({});
let compiles = 0;
let serial = '',
  installs = 0;
const decoder = new TextDecoder();
const vm = await createKernel({
  ...(candidate
    ? {
        assets: {
          baseUrl: 'https://fixture.invalid/v0.1.0/',
          fetch: async (url) => {
            const path = new URL(url).pathname;
            if (
              ![
                '/v0.1.0/x86_64/wafex/compiler.wasm',
                '/v0.1.0/x86_64/hybrid/kernel32.wasm',
                '/v0.1.0/x86_64/initramfs-alpine-rc.cpio',
              ].includes(path)
            )
              throw Error(path);
            return new Response(readFileSync('dist' + path));
          },
        },
      }
    : {}),
  distro: resolve('dist/lab/apps.ext4'),
  memoryMiB: app === 'x11' ? 512 : 1536,
  net: false,
  vsock: false,
  display: { width: 640, height: 400 },
  log: (line) => console.error(String(line).slice(0, 300)),
  extraImports({ unkernel, wafex, env }, kernel) {
    phase = () => {
      const counters = (name, len) =>
        Array.from(new BigUint64Array(env.memory.buffer, Number(kernel.exports[name]()), len), Number);
      const [hits, misses, , , otherInvalidations, , active] = counters('kwfex_abi10_phase_stats', 9);
      const [global, range, physical, , , stale] = counters('kwfex_abi10_flush_diag', 6);
      return { hits, misses, active, otherInvalidations, global, range, physical, stale };
    };
    if (app === 'gimp')
      for (const key of ['compile_snapshot', 'compile_snapshot_2page']) {
        const compile = wafex[key];
        wafex[key] = (...args) => {
          if ((compiles++ & 63) === 0 && samples.size < 16384) {
            const pc = args[0].toString(16);
            samples.set(pc, 1 + (samples.get(pc) || 0));
          }
          try {
            return compile(...args);
          } catch (error) {
            const n = key === 'compile_snapshot' ? 6 : 9;
            console.error(key, 'pc', args[0].toString(16), 'limit', args[n], error.message);
            throw error;
          }
        };
      }

    const install = unkernel.kw_host_jit_compile;
    unkernel.kw_host_jit_compile = (...args) => {
      const result = install(...args);
      if (result === 0) installs++;
      return result;
    };
  },
  onOutput(data) {
    const line = typeof data === 'string' ? data : decoder.decode(data, { stream: true });
    serial = (serial + line.replaceAll('\r', '')).slice(app === 'gimp' ? -1048576 : -16384);
    process.stdout.write(line);
  },
});
const timer = setInterval(() => {
  console.error({
    seconds: Math.round((Date.now() - start) / 1000),
    installs,
    compiles,
    ...phase(),
    topPCs: [...samples].sort((a, b) => b[1] - a[1]).slice(0, 3),
  });
  samples.clear();
}, 15000);
try {
  while (!/^\/ # /m.test(serial)) {
    if (Date.now() - start > 90000) throw Error('Shell startup timed out');
    await wait(100);
  }
  await wait(350);
  if (app === 'x11') {
    vm.write('mount -t proc proc /proc && mount -t tmpfs tmpfs /tmp && /usr/local/bin/probe.sh x11 &\n');
    const limit = Date.now() + 250000;
    const until = async (test) => {
      while (!test()) {
        if (
          Date.now() > limit ||
          /Unexpected XWD|XTEST unavailable|Segmentation fault|fb0 mmap:|event[0-9]:/.test(serial)
        )
          throw Error('Display failed');
        await wait(200);
      }
    };
    await until(() => /^X_DISPLAY$/m.test(serial));
    const state = () => {
      const frame = vm.frame();
      if (!frame) return {};
      const snapshot = inspectFrame(frame.data);
      return snapshot.ready ? snapshot : {};
    };
    await until(() => state().ready);
    vm.evdev.moveTo(0.05, 0.45);
    await until(() => state().x < 391);
    const left = state();
    vm.evdev.moveTo(0.98, 0.45);
    await until(() => state().x > 419);
    console.log({ left: left.x, right: state().x });
    vm.evdev.moveTo(107 / 640, 278 / 400);
    vm.evdev.tabletButton(272, true);
    await wait(200);
    vm.evdev.tabletButton(272, false);
    await until(() => state().ready && state().digit !== left.digit);
    console.log('X_CALCULATOR_UPDATED');
    writeFileSync('frame.rgba', vm.frame().data);
    vm.write('touch /tmp/stop-x11; wait $!; echo STATUS=$?; sync; poweroff -f\n');
  } else
    vm.write(
      'mount -t proc proc /proc && mount -t tmpfs tmpfs /tmp && /usr/local/bin/probe.sh ' +
        app +
        '; echo STATUS=$?; sync; poweroff -f\n',
    );
  const { code } = await vm.exited;
  await vm.close();
  const expected = {
    x11: /^X_CLIENTS$/m,
    blender: /^BLENDER_SCENE .+Cube/m,
    gimp: script ? /GIMP_IMAGE=64x48/ : /GIMP_IMAGE=64x48 RGB=19,117,209 DELETED/,
  };
  console.log({ code, ...vm.slotStats, compilerClosed: vm.compilerClosedClean });
  if (app === 'gimp' && !/^GIMP_VERSION=GNU Image Manipulation Program version 2\.10\.\d+.*$/m.test(serial))
    throw Error('Missing GIMP version');
  if (app === 'gimp' && !script &&
      !/^GIMP_XCF=[1-9]\d*x[1-9]\d* RGB=19,117,209 CONTROL_OK REOPENED$/m.test(serial))
    throw Error('Missing GIMP XCF round trip');
  if (app === 'gimp' && !script && !/^GIMP_PNG=[1-9]\d*x[1-9]\d* LIBPNG_VERIFIED$/m.test(serial))
    throw Error('Missing verified GIMP PNG export');
  if (app === 'gimp' && !script && !/^GIMP_PNG_SHA256=[a-f0-9]{64}$/m.test(serial))
    throw Error('Missing GIMP PNG checksum');
  if (
    code !== 0 ||
    !/^STATUS=0$/m.test(serial) ||
    !expected[app].test(serial) ||
    !serial.includes('reboot: Power down') ||
    !vm.compilerClosedClean ||
    vm.slotStats.active ||
    !installs ||
    vm.slotStats.released !== installs
  )
    throw Error('Incomplete application run');
} finally {
  clearInterval(timer);
}
