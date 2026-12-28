// SPDX-License-Identifier: MIT
import { createKernel } from '@wasys-dev/wasys/unkernel';
import {writeFileSync} from 'node:fs';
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
  if (app === 'x11') {
    vm.write('mount -t proc proc /proc && mount -t tmpfs tmpfs /tmp && /usr/local/bin/probe.sh x11 &\n');
    const limit = Date.now()+250000;
    const until = async test => {
      while(!test()) {
        if (Date.now() > limit || /Unexpected XWD|XTEST unavailable|Segmentation fault|fb0 mmap:|event[0-9]:/.test(serial)) throw Error('Display failed');
        await wait(200);
      }
    };
    await until(()=>/^X_DISPLAY$/m.test(serial));
    const snapshot = () => {
      const frame = vm.frame();
      if (!frame) return null;
      const eyes = [], calc = [];
      for (let y=0;y<400;y++) for(let x=0;x<640;x++) {
        const r=frame.data[(y*640+x)*4];
        if(x>=340 && x<610 && y>=100 && y<270) eyes.push(r);
        if(x>=25 && x<295 && y>=25 && y<375) calc.push(r);
      }
      if (!eyes.some(r=>r>200) || !eyes.some(r=>r<10) || !calc.some(r=>r>200) || !calc.some(r=>r<10)) return null;
      return { eyes, frame };
    };
    await until(snapshot);
    vm.evdev.moveTo(1000,1000);
    await wait(2000);
    const before = snapshot();
    vm.evdev.moveTo(31500,31500);
    let changed=0;
    await until(()=>{
      const after=snapshot();
      if (!after) return false;
      changed=after.eyes.filter((r,i)=>r!==before.eyes[i]).length;
      return changed > 80;
    });
    console.log({eyePixelsChanged:changed});
    writeFileSync('frame.rgba',snapshot().frame.data);
    vm.write('touch /tmp/stop-x11; wait $!; echo STATUS=$?; sync; poweroff -f\n');
  } else vm.write('mount -t proc proc /proc && mount -t tmpfs tmpfs /tmp && /usr/local/bin/probe.sh '+app+'; echo STATUS=$?; sync; poweroff -f\n');
  const {code} = await vm.exited;
  await vm.close();
  const expected = {x11: /^X_CLIENTS$/m, blender: /^BLENDER_SCENE .+Cube/m, gimp: /GIMP_IMAGE=64/};
  console.log({code, ...vm.slotStats, compilerClosed:vm.compilerClosedClean});
  if (code !== 0 || !/^STATUS=0$/m.test(serial) || !expected[app].test(serial) ||
      !serial.includes('reboot: Power down') || !vm.compilerClosedClean ||
      vm.slotStats.active || !installs || vm.slotStats.released !== installs)
    throw Error('Incomplete application run');
} finally {
  clearInterval(timer);
}
