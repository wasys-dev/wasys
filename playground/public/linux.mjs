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
async function alpine() {
  send('stage', 'Loading Alpine Linux');
  const res = await fetch(baseUrl + 'alpine.ext4');
  if (!res.ok) throw Error('Disk image returned HTTP ' + res.status);
  const bytes = await res.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(digest, (n) => n.toString(16).padStart(2, '0')).join('') !== diskHash)
    throw Error('Disk image checksum mismatch');
  return new Blob([bytes]);
}

async function boot({ file, app, cols, rows }) {
  const startedAt = performance.now();
  const params = new URL(self.location.href).searchParams;
  const memoParam = params.get('gimpMemo');
  if (memoParam !== null && !['0', '1', '2'].includes(memoParam))
    throw Error('gimpMemo must be 0, 1, or 2');
  const reuseParam = params.get('gimpReuse');
  if (reuseParam !== null && !['0', '1', '2'].includes(reuseParam))
    throw Error('gimpReuse must be 0, 1, or 2');
  const measure = app === 'gimp';
  const memoMode = measure ? Number(memoParam ?? '0') : 0;
  const memoEnabled = memoMode !== 0;
  const reuseMode = measure ? Number(reuseParam ?? '0') : 0;
  // The optional module is supplied by the cache A/B build. A missing module
  // must fail the enabled run rather than silently falling back to raw calls.
  const createLinkedMemo = memoEnabled ? (await import('./run/linked-memo.mjs')).createLinkedMemo : null;
  let memo, compilerCalls = 0, compileRequests = 0, emitted = 0;
  const stages = {}, stageStats = {};
  const mark = (name, elapsed = Math.round(performance.now() - startedAt)) => {
    if (!measure || stages[name] !== undefined) return;
    stages[name] = elapsed;
    const cache = memo?.snapshot;
    // Sample at phase boundaries only. Compiler counters below remain the
    // same cheap counters used by the 0/1 comparison.
    stageStats[name] = {
      compilerCalls, emitted, compileRequests,
      hits: cache?.hits ?? 0,
      jitMissAfterEviction: cache?.jitMissAfterEviction ?? 0,
      capacityEvictions: cache?.capacityEvictions ?? 0,
      bytes: cache?.bytes ?? 0,
      entries: cache?.entries ?? 0,
      maxPayloadBytes: cache?.maxPayloadBytes ?? 0,
      adaptiveLevel: cache?.adaptiveLevel ?? 0,
      misses: {
        keyAbsent: cache?.jitMissKeyAbsent ?? 0,
        inputChanged: cache?.jitMissInputChanged ?? 0,
        contextChanged: cache?.jitMissContextChanged ?? 0,
        twoPageChanged: cache?.jitMissTwoPageContentChanged ?? 0,
        outputCapacity: cache?.jitMissOutputCapacity ?? 0,
        outputUnavailable: cache?.jitMissOutputUnavailable ?? 0,
      },
    };
  };
  mark('boot', 0);
  let lineBuffer = '';
  function observe(part) {
    if (!measure) return;
    lineBuffer += part.replaceAll('\r', '');
    if (/^\/ # /m.test(lineBuffer)) mark('shellReady');
    const lines = lineBuffer.split('\n');
    lineBuffer = lines.pop();
    for (const line of lines) {
      if (line === 'X_SERVER') mark('xServer');
      else if (line.startsWith('GIMP_IMAGE=')) mark('image');
      else if (line.startsWith('GIMP_XCF=')) mark('xcf');
      else if (line.startsWith('GIMP_PNG=')) mark('png');
      else if (line === 'GIMP_PNG_END') mark('transferEnd');
      else if (line.startsWith('GIMP_VERSION=')) mark('version');
      else if (line.startsWith('STATUS=')) mark('status');
      else if (line.includes('reboot: Power down')) mark('powerDown');
    }
    if (lineBuffer.length > 8192) lineBuffer = lineBuffer.slice(-4096);
  }
  // Local File objects support byte ranges directly without uploading a disk.
  const distro = URL.createObjectURL(file || (await alpine()));
  const meter = setInterval(() => {
    if (reported !== count) send('installs', (reported = count));
  }, 250);
  try {
    send('stage', 'Loading the kernel and wafex');
    vm = await createKernel({
      cols,
      rows,
      distro,
      assets: { baseUrl },
      memoryMiB: app === 'blender' || app === 'gimp' ? 1536 : 512,
      display: app === 'x11' || app === 'gimp' ? { width: 640, height: 400 } : false,
      net: false,
      vsock: false,
      ...(measure ? {
        allowModuleReuse: reuseMode >= 1, allowInstanceReuse: reuseMode === 2,
        resetMIC: reuseMode === 2,
      } : {}),
      log: () => {},
      extraImports(imports) {
        const { unkernel } = imports;
        if (measure) {
          const raw = { ...imports.wafex };
          const names = ['compile_snapshot', 'compile_snapshot_2page'];
          for (const name of names) {
            const compile = raw[name];
            if (typeof compile !== 'function') throw Error('Missing wafex import: ' + name);
            raw[name] = (...args) => {
              compilerCalls++;
              const result = compile(...args);
              if (result >= 8) emitted++;
              return result;
            };
          }
          if (memoEnabled) {
            memo = createLinkedMemo(raw, () => imports.env.memory, {
              twoPage: true, branchHints: true, expanded: true, shortBlocks: true,
              singleStepExactBytes: true, adaptiveWorkingSet: memoMode === 2,
              trackMissBreakdown: true,
            });
          }
          const dispatchImports = memo?.imports ?? raw;
          for (const name of names) {
            const dispatch = dispatchImports[name];
            dispatchImports[name] = (...args) => {
              compileRequests++;
              return dispatch(...args);
            };
          }
          imports.wafex = dispatchImports;
        }
        const install = unkernel.kw_host_jit_compile;
        unkernel.kw_host_jit_compile = (...args) => {
          const result = install(...args);
          if (result === 0) count++;
          return result;
        };
      },
      onOutput(data) {
        const part = typeof data === 'string' ? data : decode.decode(data, { stream: true });
        observe(part);
        send('output', part);
      },
    });
    mark('connected');
    send('connected');
    const { code } = await vm.exited;
    await vm.close();
    mark('closed');
    const { active, installed, released } = vm.slotStats;
    if (code || active || !installed || installed !== released || !vm.compilerClosedClean)
      throw Error('Incomplete shutdown (exit ' + code + ', ' + active + ' active slots)');
    let gimp;
    if (measure) {
      // The CI host wrapper exposes counters only after the host has closed
      // and released its caches. Never accept an uninstrumented enabled run.
      const reuse = typeof globalThis.__gimpReuseStats === 'function'
        ? globalThis.__gimpReuseStats() : null;
      const modules = reuse?.boundedModuleReuse ?? null;
      const instances = reuse?.instanceReuse ?? null;
      if ((reuseMode >= 1 && (!modules?.enabled || !modules.hits || !modules.clears)) ||
          (reuseMode === 2 && (!instances?.enabled || !instances.hits || !instances.clears)) ||
          (reuseMode < 2 && instances && (instances.hits || instances.misses || instances.entries)) ||
          (reuseMode === 0 && modules && (modules.lookups || modules.hits || modules.constructs || modules.entries)) ||
          (modules && (modules.entries || modules.bytes)) || (instances && instances.entries))
        throw Error('GIMP reuse policy, hits, or cleanup failed');
      if (memoEnabled !== !!memo) throw Error('GIMP memo switch was not applied');
      const snapshot = memo?.snapshot;
      if (memoEnabled && (!snapshot.expandedEnabled || !snapshot.missBreakdownEnabled ||
          !!snapshot.adaptiveWorkingSetEnabled !== (memoMode === 2) ||
          !Number.isFinite(snapshot.jitMissAfterEviction)))
        throw Error('GIMP memo policy or diagnostics unavailable');
      const hits = snapshot?.hits ?? 0;
      const hints = snapshot?.branchHintHits ?? 0;
      const bytesBeforeClear = snapshot?.bytes ?? 0;
      const entriesBeforeClear = snapshot?.entries ?? 0;
      const maxPayloadBytes = snapshot?.maxPayloadBytes ?? 0;
      const jitMissAfterEviction = snapshot?.jitMissAfterEviction ?? 0;
      const capacityEvictions = snapshot?.capacityEvictions ?? 0;
      const adaptiveLevel = snapshot?.adaptiveLevel ?? 0;
      const adaptiveGrowths = snapshot?.adaptiveGrowths ?? 0;
      snapshot?.clear();
      const bytesAfterClear = snapshot?.bytes ?? 0;
      const entriesAfterClear = snapshot?.entries ?? 0;
      if (!compilerCalls || compileRequests !== compilerCalls + hits ||
          bytesAfterClear || entriesAfterClear || (memoEnabled && (!hits || !bytesBeforeClear)))
        throw Error('GIMP memo accounting failed');
      gimp = {
        memoMode, memoEnabled, reuseMode, reuse: { modules, instances },
        compileRequests, compilerCalls, emitted, hits, hints,
        bytesBeforeClear, entriesBeforeClear, bytesAfterClear, entriesAfterClear,
        maxPayloadBytes, jitMissAfterEviction, capacityEvictions, adaptiveLevel, adaptiveGrowths,
        wallMs: stages.closed, stages, stageStats,
      };
    }
    send('stopped', { code, installed, released, active, observed: count, compilerClosed: true, ...(gimp ? { gimp } : {}) });
  } finally {
    memo?.snapshot.clear();
    clearInterval(meter);
    URL.revokeObjectURL(distro);
  }
}

onmessage = ({ data: { type, value } }) => {
  if (type === 'boot') boot(value).catch((e) => send('error', e.message));
  if (type === 'input') vm?.write(value);
  if (type === 'frame') {
    const frame = vm?.frame();
    if (frame) postMessage({ type: 'frame', value: frame }, [frame.data.buffer]);
    else send('frame', null);
  }
  if (type === 'pointer') vm?.evdev?.moveTo(value.x, value.y);
  if (type === 'button') vm?.evdev?.tabletButton(value.code, value.down);
  if (type === 'key') vm?.evdev?.key(value.code, value.down);
  if (type === 'release') vm?.evdev?.releaseAll();
  if (type === 'size') vm?.resize(value.cols, value.rows);
};
