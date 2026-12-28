// SPDX-License-Identifier: MIT
import { createKernel } from './modules/@wasys-dev/wasys/unkernel-web.mjs';
import diskHash from './disk.mjs';

let vm,
  count = 0,
  reported = 0;
const send = (type, value) => postMessage({ type, value });
const decode = new TextDecoder();
const baseUrl = location.origin + '/v0.1.0/';

// Use the verified, read-only image as a local range server. No network
// roundtrip on page faults and no dependence on HTTP range support at the edge.
async function boot(size) {
  send('stage', 'Loading Alpine Linux');
  const res = await fetch(baseUrl + 'alpine.ext4');
  if (!res.ok) throw Error('Disk image returned HTTP ' + res.status);
  const bytes = await res.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(digest, (n) => n.toString(16).padStart(2, '0')).join('') !== diskHash)
    throw Error('Disk image checksum mismatch');
  const distro = URL.createObjectURL(new Blob([bytes]));
  const meter = setInterval(() => {
    if (reported !== count) send('installs', (reported = count));
  }, 250);
  try {
    send('stage', 'Loading the kernel and wafex');
    vm = await createKernel({
      ...size,
      distro,
      assets: { baseUrl },
      memoryMiB: 512,
      net: false,
      vsock: false,
      log: () => {},
      extraImports({ unkernel }) {
        const install = unkernel.kw_host_jit_compile;
        unkernel.kw_host_jit_compile = (...args) => {
          const result = install(...args);
          if (result === 0) count++;
          return result;
        };
      },
      onOutput(data) {
        send('output', typeof data === 'string' ? data : decode.decode(data, { stream: true }));
      },
    });
    send('connected');
    const { code } = await vm.exited;
    await vm.close();
    const { active, installed, released } = vm.slotStats;
    if (code || active || !installed || installed !== released || !vm.compilerClosedClean)
      throw Error('Incomplete shutdown (exit ' + code + ', ' + active + ' active slots)');
    send('stopped', { code, installed, released, active, observed: count, compilerClosed: true });
  } finally {
    clearInterval(meter);
    URL.revokeObjectURL(distro);
  }
}

onmessage = ({ data: { type, value } }) => {
  if (type === 'boot') boot(value).catch((e) => send('error', e.message));
  if (type === 'input') vm?.write(value);
  if (type === 'size') vm?.resize(value.cols, value.rows);
};
