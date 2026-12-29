// SPDX-License-Identifier: MIT
import { createKernel } from '/modules/@wasys-dev/wasys/unkernel-web.mjs';
import { resolveImage, withDisk, clearCache } from './disk.mjs';
import { initrd } from './initrd.mjs';

import { createLinkedMemo } from './linked-memo.mjs';

let vm;
// Replaced only in the isolated CI browser. No public runtime selection.
const profile = 'release';
let pair;
let readMemo = () => undefined;
const send = (type, value) => postMessage({ type, value });
const report = (m) => send('progress', m);
async function boot({ name, command, cols, rows }) {
  if (!navigator.storage?.getDirectory || !navigator.locks || !self.FileSystemSyncAccessHandle)
    throw Error('Local disk storage is unavailable. Try a recent Chrome window with site data enabled.');
  report({ stage: 'Resolving linux/amd64' });
  const image = await resolveImage(name);
  const launcher = await initrd(image.config, command);
  report({ id: image.id, stage: 'Opening local disk', total: image.total });
  const outcome = await withDisk(image, report, async (distro) => {
    report({ stage: 'Booting Linux' });
    const decoder = new TextDecoder();
    let serial = '',
      ready = false;
    let memo;
    let calls = 0,
      emitted = 0;
    if (profile !== 'release') pair = await (await import('./runtime-pair.mjs')).runtimePair(profile);
    vm = await (pair?.createKernel ?? createKernel)({
      ...pair?.options,
      cols,
      rows,
      distro,
      initrd: launcher,
      assets: { baseUrl: location.origin + '/v0.1.0/' },
      memoryMiB: 512,
      net: false,
      vsock: false,
      log: (line) => { if (pair && /abort|error|panic|trap|fail/i.test(line)) console.error(String(line).slice(0, 1024)); },
      extraImports(imports, kernel) {
        if (pair) pair.bind(kernel, imports.env.memory);
        if (pair && !['drain','reuse','verify','seed','record','linked','linked-base','install'].includes(profile)) return;
        const raw = { ...imports.wafex };
        for (const name of ['compile_snapshot', 'compile_snapshot_2page']) {
          const compile = raw[name];
          raw[name] = (...args) => {
            calls++;
            const result = compile(...args);
            if (result >= 8) emitted++;
            return result;
          };
        }
        memo = createLinkedMemo(raw, () => imports.env.memory, {
          twoPage: true,
          branchHints: true,
          expanded: true,
          shortBlocks: true,
          singleStepExactBytes: true,
        });
        readMemo = () => ({
          calls, emitted, hits: memo.snapshot.hits - memo.snapshot.branchHintHits,
          hints: memo.snapshot.branchHintHits, evicted: memo.snapshot.capacityEvictions,
        });
        imports.wafex = memo.imports;
      },
      onOutput(data) {
        const part = typeof data === 'string' ? data : decoder.decode(data, { stream: true });
        serial = (serial + part).slice(-4096);
        if (!ready && serial.includes('WASYS_READY')) {
          ready = true;
          send('running', null);
        }
        send('output', part);
      },
    });
    const { code, reason } = await vm.exited;
    if (pair && (code || !serial.includes('reboot: Power down')))
      console.error('Early Linux stop', code, reason, serial.slice(-500));
    if (globalThis.reportIR) {
      const trap=serial.match(/segfault at [0-9a-f]+ ip ([0-9a-f]+)/);
      if (trap) globalThis.reportIR(trap[1]);
    }
    const measured = pair ? await pair.finish(vm, readMemo()) : null;
    if (!pair) await vm.close();
    const reuse = memo ? {
      calls,
      emitted,
      hits: memo.snapshot.hits - memo.snapshot.branchHintHits,
      hints: memo.snapshot.branchHintHits,
      evicted: memo.snapshot.capacityEvictions,
      bytes: memo.snapshot.bytes,
      singleStep: memo.snapshot.singleStepExactBytesEnabled,
    } : null;
    memo?.snapshot.clear();
    if (memo && (memo.snapshot.entries || memo.snapshot.bytes)) throw Error('Translation cache not released');
    const { active, installed, released } = measured?.stock ? {} : vm.slotStats;
    const lines = serial.replaceAll('\r', '');
    const match = Array.from(lines.matchAll(/^WASYS_EXIT=(\d+)$/gm)).at(-1);
    if (
      code ||
      (!measured?.stock && (!vm.compilerClosedClean || active || !installed || released !== installed)) ||
      !lines.includes('reboot: Power down')
    )
      throw Error('Incomplete Linux shutdown');
    if (!ready || !match) throw Error(lines.match(/^WASYS_ERROR=(.+)$/m)?.[1] || 'Image failed to start');
    return { code: Number(match[1]), reuse, installed, released, active,
      compilerClosed: vm.compilerClosedClean, ...measured };
  });
  send('done', outcome);
}
onmessage = ({ data: { type, value } }) => {
  const error = (e) => send('error', e.message || String(e));
  if (type === 'boot') boot(value).catch(error);
  if (type === 'clear')
    clearCache()
      .then(() => send('cleared', null))
      .catch(error);
  if (type === 'input') vm?.write(value);
  if (type === 'sample' && pair && vm) pair.sample(vm, value, readMemo());
  if (type === 'size') vm?.resize(value.cols, value.rows);
};
