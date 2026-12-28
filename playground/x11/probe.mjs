// SPDX-License-Identifier: MIT
import { createKernel } from '@wasys-dev/wasys/unkernel';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const app = process.argv[2];
if (!['x11','gimp','blender'].includes(app)) throw Error('Choose an application');
const start = Date.now();
let serial = '', installs = 0;
const decoder = new TextDecoder();
const vm = await createKernel({
  distro: resolve('dist/lab/apps.ext4'), memoryMiB: app === 'x11' ? 512 : 1536,
  net: false, vsock: false, display: {width:640, height:400},
  log: line => console.error(String(line).slice(0,300)),
  extraImports({unkernel}) {
    const install = unkernel.kw_host_jit_compile;
    unkernel.kw_host_jit_compile = (...args) => {
      const result = install(...args);
      if (result === 0) installs++;
      return result;
    };
  },
  onOutput(data) {
    const line = typeof data === 'string' ? data : decoder.decode(data,{stream:true});
    serial = (serial + line.replaceAll('\r','')).slice(-16384);
    process.stdout.write(line);
  }
});
const timer = setInterval(() => console.error({seconds: Math.round((Date.now()-start)/1000),installs}), 15000);
try {
  while (!/^\/ # /m.test(serial)) {
    if (Date.now()-start>90000) throw Error('Shell startup timed out');
    await wait(100);
  }
  await wait(350);
  vm.write('mount -t proc proc /proc && mount -t tmpfs tmpfs /tmp && /usr/local/bin/probe.sh '+app+'; echo STATUS=$?; sync; poweroff -f\n');
  const {code} = await vm.exited;
  await vm.close();
  const expected = {x11: /^X_CLIENTS$/m, blender: /^BLENDER_SCENE .+Cube/m, gimp: /GIMP_BATCH/};
  console.log({code, ...vm.slotStats, compilerClosed:vm.compilerClosedClean});
  if (code !== 0 || !/^STATUS=0$/m.test(serial) || !expected[app].test(serial) ||
      !serial.includes('reboot: Power down') || !vm.compilerClosedClean ||
      vm.slotStats.active || !installs || vm.slotStats.released !== installs)
    throw Error('Incomplete application run');
} finally {
  clearInterval(timer);
}
