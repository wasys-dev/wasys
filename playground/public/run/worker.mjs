// SPDX-License-Identifier: MIT
import { createKernel } from '/modules/@wasys-dev/wasys/unkernel-web.mjs';
import { resolveImage, withDisk, clearCache } from './disk.mjs';
import { initrd } from './initrd.mjs';

let vm;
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
    vm = await createKernel({
      cols,
      rows,
      distro,
      initrd: launcher,
      assets: { baseUrl: location.origin + '/v0.1.0/' },
      memoryMiB: 512,
      net: false,
      vsock: false,
      log: () => {},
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
    const { code } = await vm.exited;
    await vm.close();
    const { active, installed, released } = vm.slotStats;
    const lines = serial.replaceAll('\r', '');
    const match = Array.from(lines.matchAll(/^WASYS_EXIT=(\d+)$/gm)).at(-1);
    if (
      code ||
      !vm.compilerClosedClean ||
      active ||
      !installed ||
      released !== installed ||
      !lines.includes('reboot: Power down')
    )
      throw Error('Incomplete Linux shutdown');
    if (!ready || !match) throw Error(lines.match(/^WASYS_ERROR=(.+)$/m)?.[1] || 'Image failed to start');
    return { code: Number(match[1]), installed, released, active, compilerClosed: true };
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
  if (type === 'size') vm?.resize(value.cols, value.rows);
};
