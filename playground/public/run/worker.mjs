// SPDX-License-Identifier: MIT
import { createKernel } from '/modules/@wasys-dev/wasys/unkernel-web.mjs';
import { resolveImage, withDisk, clearCache } from './disk.mjs';
import { initrd } from './initrd.mjs';

import { createLinkedMemo } from './linked-memo.mjs';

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
    let memo;
    let calls = 0,
      emitted = 0;
    const profileEnabled = new URL(self.location.href).searchParams.get('nodeReadyProfile') === '1';
    // compile_snapshot has no ASID parameter, so PC/page counts are aggregate
    // churn indicators and do not identify an invalidation or owning process.
    const profile = profileEnabled
      ? { active: null, points: {}, lineBuffer: '', scopes: {}, nodePid: null, maps: [] }
      : null;
    const newProfileScope = ({discoverPage = false, samplePage = null, sampleStartCall = 0} = {}) => ({
      discoverPage,
      pcPageCalls: discoverPage ? new Map() : null,
      samplePage,
      samplePageNumber: samplePage === null ? null : samplePage >> 12n,
      firstSampleEndCall: sampleStartCall + 50,
      nextSampleCall: sampleStartCall + 10000,
      sampleStartCall,
      sampledCandidateCallbacks: 0,
      sampledCandidateInputBytes: 0,
      sampledCandidateSingleSteps: 0,
      samples: [],
    });
    const readU64Export = (name, fields) => {
      try {
        const exports = vm?.kernel?.exports;
        const memory = vm?.kernel?.memory;
        const read = exports?.[name];
        if (typeof read !== 'function' || !memory?.buffer) return null;
        const rawPointer = read();
        const pointer = typeof rawPointer === 'bigint' ? Number(rawPointer) : Number(rawPointer);
        if (!Number.isSafeInteger(pointer) || pointer < 0) return null;
        const view = new DataView(memory.buffer, pointer, fields.length * 8);
        return Object.fromEntries(fields.map((field, index) => [
          field, Number(view.getBigUint64(index * 8, true)),
        ]));
      } catch {
        return null;
      }
    };
    const readWafexDiagnostics = () => ({
      adapter: readU64Export('kwfex_abi10_adapter_diagnostics', [
        'blockCalls', 'moduleInstallCalls', 'lastResult', 'preparedValid', 'preparedBlocks',
        'effectiveWritable', 'metadataFailures', 'compileErrors', 'installRetries', 'installRollbacks',
      ]),
      phase: readU64Export('kwfex_abi10_phase_stats', [
        'hits', 'misses', 'physicalInvalidatorCalls', 'directEvictions', 'otherInvalidationEvictions',
        'totalInvalidations', 'activeSlots', 'installedSlots', 'releasedSlots',
      ]),
      flush: readU64Export('kwfex_abi10_flush_diag', [
        'flushAllEvictions', 'rangeInvalidationEvictions', 'physicalInvalidationEvictions',
        'orderBFlushes', 'invalidations', 'staleReplaces', 'pfnRebindHits', 'physicalFastSkips',
        'vaFastSkips', 'aliasFastSkips', 'asSwitches', 'flushAllCalls', 'flushRangeCalls',
        'writableAliases', 'kernelWrites', 'filteredSyscalls', 'signalRedirects', 'dataCacheFlushes',
        'execPfnOverflowed', 'activeWriteOverflowed', 'execPfnCount', 'activeWritePfnCount',
        'invalidationPollCalls', 'invalidationPollOverflows', 'invalidationPollMaxBatch',
        'invalidationEvents', 'asSwitchEvents', 'kernelWriteEvents', 'unbindAllCalls',
        'unbindMappingEvents', 'rebindHashMismatches', 'rebindPermissionRejects',
      ]),
    });
    const hashInput = (memory, ptrArg, lengthArg) => {
      try {
        const pointer = Number(ptrArg);
        const length = Number(lengthArg);
        if (!Number.isSafeInteger(pointer) || pointer < 0 || !Number.isSafeInteger(length) || length <= 0)
          return null;
        const bytes = new Uint8Array(memory.buffer, pointer, length);
        let hash = 0x811c9dc5;
        for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
        return '0x' + hash.toString(16).padStart(8, '0');
      } catch {
        return null;
      }
    };
    const mapEntryForPage = (pageBase) => profile?.maps.find(line => {
      const match = line.match(/^([0-9a-f]+)-([0-9a-f]+)\s+(\S+)/i);
      if (!match) return false;
      const startAddress = BigInt('0x' + match[1]);
      const endAddress = BigInt('0x' + match[2]);
      return startAddress <= pageBase && pageBase < endAddress;
    }) ?? null;
    const profilePoint = () => {
      let runtimeStats;
      try {
        runtimeStats = vm?.stats?.();
      } catch (error) {
        runtimeStats = { error: error.message };
      }
      const cache = memo?.snapshot;
      return {
        atMs: performance.now(),
        translationCalls: calls,
        translationEmitted: emitted,
        translation: {calls, emitted},
        memo: cache ? {
          hits: cache.hits,
          branchHintHits: cache.branchHintHits,
          misses: cache.misses,
          bypasses: cache.bypasses,
          branchHintMisses: cache.branchHintMisses,
          branchHintBypasses: cache.branchHintBypasses,
          capacityEvictions: cache.capacityEvictions,
          bytes: cache.bytes,
        } : null,
        wafex: readWafexDiagnostics(),
        jit: runtimeStats?.jit ?? null,
        slots: vm?.slotStats ?? null,
      };
    };
    const profileLine = (line) => {
      if (!profile) return;
      const clean = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim();
      if (clean.startsWith('WASYS_NODE_MAP_PID ')) {
        profile.nodePid = clean.slice('WASYS_NODE_MAP_PID '.length);
      } else if (clean.startsWith('WASYS_NODE_MAP ')) {
        profile.maps.push(clean.slice('WASYS_NODE_MAP '.length));
      } else if (clean === 'WASYS_NODE_STEP_BEGIN 10000') {
        profile.active = newProfileScope({discoverPage: true});
      } else if (clean.startsWith('WASYS_NODE_STEP_END 10000 ')) {
        const scope = profile.active;
        profile.scopes.sum10000 = scope;
        const writablePages = [...(scope?.pcPageCalls ?? new Map()).entries()]
          .map(([page, compileCalls]) => ({page: '0x' + page + '000', compileCalls}))
          .filter(({page}) => {
            const mapEntry = mapEntryForPage(BigInt(page));
            const permissions = mapEntry?.match(/^[0-9a-f]+-[0-9a-f]+\s+(\S+)/i)?.[1];
            return permissions?.includes('w') && permissions.includes('x');
          })
          .sort((a, b) => b.compileCalls - a.compileCalls);
        profile.discoveryPage = writablePages[0]?.page ?? null;
        profile.active = null;
      } else if (clean === 'WASYS_NODE_STEP_BEGIN 100000') {
        profile.points.sum100000Start = profilePoint();
        profile.active = newProfileScope({
          samplePage: profile.discoveryPage ? BigInt(profile.discoveryPage) : null,
          sampleStartCall: calls,
        });
      } else if (clean.startsWith('WASYS_NODE_STEP_END 100000 ')) {
        profile.points.sum100000End = profilePoint();
        profile.scopes.sum100000 = profile.active;
        profile.active = null;
      }
    };
    const profileOutput = (part) => {
      if (!profile) return;
      profile.lineBuffer += part.replaceAll('\r', '');
      let newline;
      while ((newline = profile.lineBuffer.indexOf('\n')) !== -1) {
        profileLine(profile.lineBuffer.slice(0, newline));
        profile.lineBuffer = profile.lineBuffer.slice(newline + 1);
      }
      if (profile.lineBuffer.length > 8192) profile.lineBuffer = profile.lineBuffer.slice(-4096);
    };
    const profileSummary = () => {
      if (!profile) return undefined;
      const scope = profile.scopes.sum100000;
      const start = profile.points.sum100000Start;
      const end = profile.points.sum100000End;
      const delta = (group, key) => {
        const a = start?.[group]?.[key];
        const b = end?.[group]?.[key];
        return Number.isFinite(a) && Number.isFinite(b) ? b - a : null;
      };
      const hotPage = scope?.samplePage === null || !scope ? null
        : '0x' + scope.samplePage.toString(16);
      const hotPageAddress = hotPage ? scope.samplePage : null;
      const hotPageMap = hotPageAddress === null ? null : profile.maps.find(line => {
        const match = line.match(/^([0-9a-f]+)-([0-9a-f]+)\s+(\S+)/i);
        if (!match) return false;
        const startAddress = BigInt('0x' + match[1]);
        const endAddress = BigInt('0x' + match[2]);
        return startAddress <= hotPageAddress && hotPageAddress < endAddress;
      }) ?? null;
      const deltaObject = (before, after, keys) => before && after
        ? Object.fromEntries(keys.map(key => [key, after[key] - before[key]]))
        : null;
      return {
        schema: 'node-ready-profile-v2',
        points: profile.points,
        hotPageDiscovery: {
          step: 10000,
          writableExecutablePage: profile.discoveryPage,
          candidateCalls: profile.discoveryPage
            ? profile.scopes.sum10000?.pcPageCalls.get(profile.discoveryPage.slice(2, -3)) ?? null
            : null,
        },
        windowDelta: {
          webAssemblyCompileMs: delta('jit', 'compileMs'),
          webAssemblyBlocksCompiled: delta('jit', 'blocksCompiled'),
          memoHits: delta('memo', 'hits'),
          memoBranchHintHits: delta('memo', 'branchHintHits'),
          memoMisses: delta('memo', 'misses'),
          memoBypasses: delta('memo', 'bypasses'),
          memoBranchHintMisses: delta('memo', 'branchHintMisses'),
          memoBranchHintBypasses: delta('memo', 'branchHintBypasses'),
          memoCapacityEvictions: delta('memo', 'capacityEvictions'),
          slotInstalls: delta('slots', 'installed'),
          slotReleases: delta('slots', 'released'),
          wafexAdapter: deltaObject(start?.wafex?.adapter, end?.wafex?.adapter, [
            'blockCalls', 'moduleInstallCalls', 'metadataFailures', 'compileErrors',
            'installRetries', 'installRollbacks',
          ]),
          wafexPhase: deltaObject(start?.wafex?.phase, end?.wafex?.phase, [
            'hits', 'misses', 'physicalInvalidatorCalls', 'directEvictions',
            'otherInvalidationEvictions', 'totalInvalidations', 'installedSlots', 'releasedSlots',
          ]),
          wafexFlush: deltaObject(start?.wafex?.flush, end?.wafex?.flush, [
            'flushAllEvictions', 'rangeInvalidationEvictions', 'physicalInvalidationEvictions',
            'orderBFlushes', 'invalidations', 'staleReplaces', 'pfnRebindHits',
            'physicalFastSkips', 'vaFastSkips', 'aliasFastSkips', 'asSwitches', 'flushAllCalls',
            'flushRangeCalls', 'writableAliases', 'kernelWrites', 'filteredSyscalls',
            'signalRedirects', 'dataCacheFlushes', 'invalidationPollCalls',
            'invalidationPollOverflows', 'invalidationEvents', 'asSwitchEvents',
            'kernelWriteEvents', 'unbindAllCalls', 'unbindMappingEvents', 'rebindHashMismatches',
            'rebindPermissionRejects',
          ]),
        },
        sum100000: scope ? {
          compileCalls: delta('translation', 'calls'),
          linkedMemoRequests: (() => {
            const hits = delta('memo', 'hits');
            const misses = delta('memo', 'misses');
            const bypasses = delta('memo', 'bypasses');
            return [hits, misses, bypasses].every(Number.isFinite) ? hits + misses + bypasses : null;
          })(),
          emitted: delta('translation', 'emitted'),
          translationCallbackTimeMs: null,
          hotPageEvidence: {
            hotPage,
            sampledPage: hotPage,
            sampleCadence: 'first 50 raw callbacks, then every 10000th raw callback; retain candidate-page samples only',
            sampledCandidateCallbacks: scope.sampledCandidateCallbacks,
            sampledCandidateInputBytes: scope.sampledCandidateInputBytes,
            sampledCandidateSingleSteps: scope.sampledCandidateSingleSteps,
            candidatePageMatchesAllSamples: scope.samples.length > 0 &&
              scope.samples.every(sample => sample.page === hotPage),
            nodePid: profile.nodePid,
            procMapsEntry: hotPageMap,
            samples: scope.samples,
            exactSingleStepBypassCount: null,
            exactSingleStepBypassNote: 'The pinned ABI exposes install, writable, invalidation, and eviction diagnostics but not WafexExtCacheStats.single_step_bypasses; sampled max_insns and writable metadata are reported instead.',
          },
        } : null,
      };
    };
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
      extraImports(imports) {
        const raw = { ...imports.wafex };
        for (const name of ['compile_snapshot', 'compile_snapshot_2page']) {
          const compile = raw[name];
          raw[name] = (...args) => {
            calls++;
            const scope = profile?.active;
            let sample = null;
            if (scope) {
              if (scope.discoverPage) {
                const pc = typeof args[0] === 'bigint' ? args[0] : BigInt(args[0]);
                const pcPage = pc >> 12n;
                const key = pcPage.toString(16);
                scope.pcPageCalls.set(key, (scope.pcPageCalls.get(key) ?? 0) + 1);
              }
              if (scope.samplePageNumber !== null &&
                  (calls <= scope.firstSampleEndCall || calls === scope.nextSampleCall)) {
                if (calls === scope.nextSampleCall) scope.nextSampleCall += 10000;
                const pc = typeof args[0] === 'bigint' ? args[0] : BigInt(args[0]);
                const pcPage = pc >> 12n;
                if (pcPage === scope.samplePageNumber) {
                  scope.sampledCandidateCallbacks++;
                  const length = Number(args[2]);
                  scope.sampledCandidateInputBytes += Number.isSafeInteger(length) && length > 0 ? length : 0;
                  const limit = Number(name === 'compile_snapshot_2page' ? args[9] : args[6]);
                  if (limit <= 1) scope.sampledCandidateSingleSteps++;
                  sample = {
                    pc: '0x' + pc.toString(16),
                    page: '0x' + pcPage.toString(16) + '000',
                    flags: name === 'compile_snapshot_2page' ? Number(args[10]) >>> 0 : null,
                    max_insns: limit,
                    len: length,
                    fnv1a32: hashInput(imports.env.memory, args[1], args[2]),
                    page2Fnv1a32: name === 'compile_snapshot_2page'
                      ? hashInput(imports.env.memory, args[4], args[5]) : null,
                    rawCallbackOrdinal: calls - scope.sampleStartCall,
                  };
                }
              }
            }
            const result = compile(...args);
            if (result >= 8) emitted++;
            if (scope && sample) {
              const branchHintFlag = 0x01000000;
              const limit = sample.max_insns;
              scope.samples.push({
                ...sample,
                linkedMemo: name === 'compile_snapshot_2page' && !(sample.flags & branchHintFlag)
                  ? 'bypass:branch-flag-off'
                  : limit <= 1
                    ? 'bypass:single-instruction-limit'
                    : 'raw-compiler-callback; dispatch miss/bypass detail unavailable at this boundary',
                effectiveWritable: readWafexDiagnostics()?.adapter?.effectiveWritable ?? null,
              });
              }
            return result;
          };
        }
        memo = createLinkedMemo(raw, () => imports.env.memory, {
          twoPage: true,
          branchHints: true,
          expanded: true,
          shortBlocks: true,
        });
        imports.wafex = memo.imports;
      },
      onOutput(data) {
        const part = typeof data === 'string' ? data : decoder.decode(data, { stream: true });
        profileOutput(part);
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
    const reuse = {
      calls,
      emitted,
      hits: memo.snapshot.hits - memo.snapshot.branchHintHits,
      hints: memo.snapshot.branchHintHits,
      evicted: memo.snapshot.capacityEvictions,
      bytes: memo.snapshot.bytes,
    };
    memo.snapshot.clear();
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
    return {
      code: Number(match[1]),
      reuse,
      installed,
      released,
      active,
      compilerClosed: true,
      ...(profile ? { nodeReadyProfile: profileSummary() } : {}),
    };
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
