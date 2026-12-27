// SPDX-License-Identifier: MIT
// This module runs unchanged in the Node consumer and in the browser.
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function boot(spec, distro, assets, wafexRuntime) {
  const {createKernel} = await import(spec);
  let serial = '';
  const decoder = new TextDecoder();
  const start = performance.now();
  const vm = await createKernel({
    distro, assets, wafexRuntime, memoryMiB: 512, net: false, vsock: false, log: () => {},
    onOutput(data) {
      serial += typeof data === 'string' ? data : decoder.decode(data, {stream: true});
    },
  });
  let code;
  try {
    while (!/ALPINE_READY|^\/ # /m.test(serial)) {
      if (performance.now() - start > 90000) throw Error('No shell prompt');
      await delay(100);
    }
    await delay(350);
    vm.write('echo OS=$(cat /etc/alpine-release); echo ARCH=$(uname -m); /bin/true && echo ELF=$?; echo PIPE=$(printf "a\\nb\\nc\\n" | wc -l); sh -c "exit 42"; echo WAIT=$?; sync; poweroff -f\n');
    let timer;
    try {
      const result = await Promise.race([
        vm.exited,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('No power down')), 60000);
        }),
      ]);
      code = result.code;
    } finally {
      clearTimeout(timer);
    }
    for (const pattern of [/^OS=3\.21\.3$/m, /^ARCH=x86_64$/m, /^ELF=0$/m, /^PIPE=\s*3$/m,
                           /^WAIT=42$/m, /reboot: Power down/]) {
      if (!pattern.test(serial.replaceAll('\r', ''))) throw Error('Missing ' + pattern);
    }
  } catch (err) {
    console.error(serial.slice(-1200));
    throw err;
  } finally {
    await vm.close();
  }
  const {active, installed, released} = vm.slotStats;
  if (code !== 0 || active !== 0 || !(installed > 0) || installed !== released || !vm.compilerClosedClean)
    throw Error('Unclean shutdown: ' + JSON.stringify({code, active, installed, released}));
  const stats = vm.executionStats?.stats;
  if (wafexRuntime && (!(stats?.insnsExecuted > 0) || !(stats.realFexCirExports > 0)
      || stats.fixtureCirExports !== 0 || stats.rollbackFailed !== 0 || stats.registerWhileBusyViolations !== 0))
    throw Error('Expected real FEX cold IR execution and clean rollback');
  return {spec, code, installed, released, active, compilerClosed: true,
    ...(wafexRuntime ? {execution:wafexRuntime.mode, stats} : {}),
    stages: ['Alpine 3.21.3', 'x86_64', 'ELF=0', 'PIPE=3', 'WAIT=42', 'Power down', 'closed'],
    elapsedMs: Math.round(performance.now() - start)};
}
