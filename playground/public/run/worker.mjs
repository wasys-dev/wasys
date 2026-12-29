// SPDX-License-Identifier: MIT
import { createKernel } from '/modules/@wasys-dev/wasys/unkernel-web.mjs';
import { resolveImage, withDisk, clearCache } from './disk.mjs';
import { initrd } from './initrd.mjs';

import { createLinkedMemo } from './linked-memo.mjs';
import { createLinkedMemo as createShadow } from './candidate-memo.mjs';
import { sameBytes } from './same-bytes.mjs';

// CI diagnostic only. Only the baseline can compile or write to guest memory.
// The shadow sees the same staged spans before any aliased output is written.
function withShadow(raw, memory, options, counts) {
  const live = createLinkedMemo(raw, memory, options);
  const scratch = {buffer:new ArrayBuffer(0)};
  let status, consumed = 0, requested = 0n, count, output, forwarded;
  const mirror = () => {
    forwarded = true;
    if (status >= 8) {
      new Uint8Array(scratch.buffer, output, Number(status)).set(
        new Uint8Array(memory().buffer, output, Number(status)));
      new Uint8Array(scratch.buffer, count, 4).set(new Uint8Array(memory().buffer, count, 4));
    }
    return status;
  };
  const shadow = createShadow({
    compile_snapshot:mirror, compile_snapshot_2page:mirror,
    take_consumed_bytes:() => consumed, get_requested_branch_page:() => requested,
  }, () => scratch, options);
  const imports = {...live.imports};
  for (const name of ['compile_snapshot', 'compile_snapshot_2page']) {
    const two = name === 'compile_snapshot_2page';
    imports[name] = (...args) => {
      const buffer = memory().buffer;
      if (scratch.buffer.byteLength !== buffer.byteLength) scratch.buffer = new ArrayBuffer(buffer.byteLength);
      const stage = (idx) => {
        const p = Number(args[idx]), n = Number(args[idx + 1]);
        if (n) new Uint8Array(scratch.buffer, p, n).set(new Uint8Array(buffer, p, n));
      };
      stage(1);
      if (two) stage(4);
      count = Number(args[two ? 6 : 3]);
      output = Number(args[two ? 7 : 4]);
      const oldHits = live.snapshot.hits;
      status = live.imports[name](...args);
      if (memory().buffer.byteLength !== buffer.byteLength) throw Error('memory grew during compile');
      const compiled = live.snapshot.hits === oldHits;
      consumed = live.imports.take_consumed_bytes();
      requested = live.imports.get_requested_branch_page();
      forwarded = false;
      const answer = shadow.imports[name](...args);
      const same = (p,n) => sameBytes(new Uint8Array(buffer,p,n),new Uint8Array(scratch.buffer,p,n));
      if (Number(answer) !== Number(status) || shadow.imports.take_consumed_bytes() !== consumed ||
          shadow.imports.get_requested_branch_page() !== requested ||
          (status >= 8 && (!same(count,4) || !same(output,Number(status))))) {
        throw Error('shadow response mismatch at request ' + counts.requests);
      }
      ++counts.requests;
      if (compiled) ++counts.baseline;
      if (forwarded) ++counts.candidate;
      if (compiled && !forwarded) ++counts.saved;
      if (!compiled && forwarded) ++counts.lost;
      if (compiled && !forwarded && status >= 8) ++counts.savedModules;
      if (!compiled && forwarded && status >= 8) ++counts.lostModules;
      return status;
    };
  }
  imports.take_consumed_bytes = () => { const n = consumed; consumed = 0; return n; };
  imports.get_requested_branch_page = () => { const p = requested; requested = 0n; return p; };
  return {imports, snapshot:live.snapshot};
}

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
    const shadowCounts = {requests:0,baseline:0,candidate:0,saved:0,lost:0,savedModules:0,lostModules:0};
    let calls = 0,
      emitted = 0;
    let linkedMemoCallbackCalls = 0,
      linkedMemoCallbackTimeMs = 0,
      rawCompilerCallbackTimeMs = 0,
      webAssemblyModuleConstructs = 0,
      webAssemblyModuleConstructTimeMs = 0,
      webAssemblyInstanceConstructs = 0,
      webAssemblyInstanceConstructTimeMs = 0,
      observedMemoMisses = 0,
      observedMemoBypasses = 0;
    const workerParams = new URL(self.location.href).searchParams;
    const profileEnabled = workerParams.get('nodeReadyProfile') === '1';
    const singleStepExactBytesEnabled = profileEnabled &&
      workerParams.get('singleStepExactBytes') === '1';
    const boundedModuleReuseEnabled = singleStepExactBytesEnabled &&
      workerParams.get('boundedModuleReuse') === '1';
    const instanceReuseEnabled = boundedModuleReuseEnabled &&
      workerParams.get('instanceReuse') === '1';
    // compile_snapshot has no ASID parameter, so PC/page counts are aggregate
    // churn indicators and do not identify an invalidation or owning process.
    const profile = profileEnabled
      ? { active: null, points: {}, lineBuffer: '', scopes: {}, nodePid: null, maps: [], npmPeakRssKiB: null, errors: [] }
      : null;
    const newProfileScope = ({discoverPage = false, sampleStartCall = 0} = {}) => ({
      discoverPage,
      pcPageCalls: discoverPage ? new Map() : null,
      firstSampleEndCall: sampleStartCall + 50,
      nextSampleCall: sampleStartCall + 10000,
      sampleStartCall,
      sampledPageCounts: new Map(),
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
        singleStepExactBytesEnabled,
        boundedModuleReuseEnabled,
        instanceReuseEnabled,
        translationCalls: calls,
        translationEmitted: emitted,
        translation: {calls, emitted},
        callbackTiming: profileEnabled ? {
          linkedMemoCallbackCalls,
          linkedMemoCallbackTimeMs,
          rawCompilerCallbackTimeMs,
          webAssemblyModuleConstructs,
          webAssemblyModuleConstructTimeMs,
          webAssemblyInstanceConstructs,
          webAssemblyInstanceConstructTimeMs,
        } : null,
        shadow: {...shadowCounts},
        memo: cache ? {
          hits: cache.hits,
          branchHintHits: cache.branchHintHits,
          misses: cache.misses,
          bypasses: cache.bypasses,
          branchHintMisses: cache.branchHintMisses,
          branchHintBypasses: cache.branchHintBypasses,
          capacityEvictions: cache.capacityEvictions,
          sharedPageBytes: cache.sharedPageBytes ?? 0,
          entries: cache.entries,
          twoPageEntries: cache.twoPageEntries,
          twoPageMisses: cache.twoPageMisses,
          jitMissKeyAbsent: cache.jitMissKeyAbsent,
          jitMissInputChanged: cache.jitMissInputChanged,
          jitMissContextChanged: cache.jitMissContextChanged,
          jitMissTwoPageContentChanged: cache.jitMissTwoPageContentChanged,
          jitMissOutputCapacity: cache.jitMissOutputCapacity,
          jitMissOutputUnavailable: cache.jitMissOutputUnavailable,
          missBreakdown: cache.missBreakdownEnabled ? cache.missBreakdown : null,
          bytes: cache.bytes,
        } : null,
        wafex: readWafexDiagnostics(),
        jit: runtimeStats?.jit ?? null,
        slots: vm?.slotStats ?? null,
        boundedModuleReuse: vm?.boundedModuleReuseStats ?? null,
        instanceReuse: vm?.instanceReuseStats ?? null,
      };
    };
    const profileLine = (line) => {
      if (!profile) return;
      const clean = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim();
      if (clean.startsWith('WASYS_NODE_MAP_PID ')) {
        profile.nodePid = clean.slice('WASYS_NODE_MAP_PID '.length);
      } else if (clean.startsWith('WASYS_NODE_MAP ')) {
        profile.maps.push(clean.slice('WASYS_NODE_MAP '.length));
      } else if (clean.startsWith('WASYS_NPM_PEAK_RSS_KB ')) {
        const value = Number(clean.slice('WASYS_NPM_PEAK_RSS_KB '.length));
        if (Number.isFinite(value)) profile.npmPeakRssKiB = value;
      } else if (clean === 'WASYS_NPM_BEGIN') {
        memo?.snapshot.resetMissBreakdown?.();
        profile.active = newProfileScope({sampleStartCall:calls});
        profile.npmStart = profilePoint();
      } else if (clean.startsWith('WASYS_NPM_RC ')) {
        profile.npmEnd = profilePoint();
        profile.scopes.npm = profile.active;
        profile.active = null;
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
          sampleStartCall: calls,
        });
      } else if (clean.startsWith('WASYS_NODE_STEP_END 100000 ')) {
        profile.points.sum100000End = profilePoint();
        profile.scopes.sum100000 = profile.active;
        profile.active = null;
        send('nodeReadyProfile', profileSummary());
      }
    };
    const profileOutput = (part) => {
      if (!profile) return;
      profile.lineBuffer += part.replaceAll('\r', '');
      let newline;
      while ((newline = profile.lineBuffer.indexOf('\n')) !== -1) {
        const line = profile.lineBuffer.slice(0, newline);
        try {
          profileLine(line);
        } catch (error) {
          profile.errors.push(String(error?.stack || error).slice(0, 500));
        }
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
      const topSampledPages = scope ? [...scope.sampledPageCounts.entries()]
        .map(([page, samples]) => ({page, samples}))
        .sort((a, b) => b.samples - a.samples)
        .slice(0, 5) : [];
      const hotPage = topSampledPages[0]?.page ?? null;
      const samplesForHotPage = scope && hotPage
        ? scope.samples.filter(sample => sample.page === hotPage) : [];
      const hotPageAddress = hotPage ? BigInt(hotPage) : null;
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
      const moduleReuseWindow = (before, after) => before && after ? {
        lookups: after.lookups - before.lookups,
        hits: after.hits - before.hits,
        hintHits: (after.hintHits ?? 0) - (before.hintHits ?? 0),
        comparisonBytes: after.comparisonBytes - before.comparisonBytes,
        fullComparisons: after.fullComparisons - before.fullComparisons,
        misses: after.misses - before.misses,
        constructs: after.constructs - before.constructs,
        admissions: after.admissions - before.admissions,
        evictions: after.evictions - before.evictions,
        oversized: after.oversized - before.oversized,
        lookupFailures: after.lookupFailures - before.lookupFailures,
        entriesAtEnd: after.entries,
        retainedBytesAtEnd: after.bytes,
        peakEntries: after.peakEntries,
        peakBytes: after.peakBytes,
        maxEntries: after.maxEntries,
        maxBytes: after.maxBytes,
      } : null;
      const instanceReuseWindow = (before, after) => before && after ? {
        hits: after.hits - before.hits,
        misses: after.misses - before.misses,
        evictions: after.evictions - before.evictions,
        micPromotions: after.micPromotions - before.micPromotions,
        micResetHits: after.micResetHits - before.micResetHits,
        auditedSafe: after.auditedSafe - before.auditedSafe,
        skippedUnsafe: after.skippedUnsafe - before.skippedUnsafe,
        mutablePrivateGlobals: after.mutablePrivateGlobals - before.mutablePrivateGlobals,
        mutablePrivateGlobalCount: after.mutablePrivateGlobalCount - before.mutablePrivateGlobalCount,
        mutableImportedGlobalCount: after.mutableImportedGlobalCount - before.mutableImportedGlobalCount,
        statefulImports: after.statefulImports - before.statefulImports,
        privateTableOrMemory: after.privateTableOrMemory - before.privateTableOrMemory,
        initializerOrPrivateSegment: after.initializerOrPrivateSegment - before.initializerOrPrivateSegment,
        memoryImportNotShared: after.memoryImportNotShared - before.memoryImportNotShared,
        malformedOrUnsupported: after.malformedOrUnsupported - before.malformedOrUnsupported,
        entriesAtEnd: after.entries,
        peakEntries: after.peakEntries,
        maxEntries: after.maxEntries,
      } : null;
      const npmStart = profile.npmStart;
      const npmEnd = profile.npmEnd;
      return {
        schema: 'node-ready-profile-v2',
        diagnosticErrors: profile.errors,
        singleStepExactBytesEnabled,
        boundedModuleReuseEnabled,
        instanceReuseEnabled,
        points: profile.points,
        hotPageDiscovery: {
          step: 10000,
          writableExecutablePage: profile.discoveryPage,
          candidateCalls: profile.discoveryPage
            ? profile.scopes.sum10000?.pcPageCalls.get(profile.discoveryPage.slice(2, -3)) ?? null
            : null,
        },
        windowDelta: {
          shadowStart: start?.shadow,
          shadowEnd: end?.shadow,
          webAssemblyCompileMs: delta('jit', 'compileMs'),
          webAssemblyModulesCompiled: delta('jit', 'compiled'),
          webAssemblyModulesFreed: delta('jit', 'freed'),
          webAssemblyCompileFailures: delta('jit', 'failed'),
          webAssemblyModuleBytes: delta('jit', 'bytes'),
          externalModuleConstructs: delta('callbackTiming', 'webAssemblyModuleConstructs'),
          externalModuleConstructTimeMs: delta('callbackTiming', 'webAssemblyModuleConstructTimeMs'),
          externalInstanceConstructs: delta('callbackTiming', 'webAssemblyInstanceConstructs'),
          externalInstanceConstructTimeMs: delta('callbackTiming', 'webAssemblyInstanceConstructTimeMs'),
          linkedMemoCallbackCalls: delta('callbackTiming', 'linkedMemoCallbackCalls'),
          linkedMemoCallbackTimeMs: delta('callbackTiming', 'linkedMemoCallbackTimeMs'),
          rawCompilerCallbackTimeMs: delta('callbackTiming', 'rawCompilerCallbackTimeMs'),
          linkedMemoNonCompilerCallbackTimeMs: (() => {
            const linked = delta('callbackTiming', 'linkedMemoCallbackTimeMs');
            const raw = delta('callbackTiming', 'rawCompilerCallbackTimeMs');
            return Number.isFinite(linked) && Number.isFinite(raw) ? linked - raw : null;
          })(),
          boundedModuleReuse: moduleReuseWindow(start?.boundedModuleReuse, end?.boundedModuleReuse),
          instanceReuse: instanceReuseWindow(start?.instanceReuse, end?.instanceReuse),
          memoHits: delta('memo', 'hits'),
          memoBranchHintHits: delta('memo', 'branchHintHits'),
          memoMisses: delta('memo', 'misses'),
          memoBypasses: delta('memo', 'bypasses'),
          memoBranchHintMisses: delta('memo', 'branchHintMisses'),
          memoBranchHintBypasses: delta('memo', 'branchHintBypasses'),
          memoCapacityEvictions: delta('memo', 'capacityEvictions'),
          memoShare: end?.memo?.sharedPageBytes,
          memoEntries: end?.memo?.entries,
          memoBytes: end?.memo?.bytes,
          twoPageEntries: end?.memo?.twoPageEntries,
          twoPageMisses: delta('memo', 'twoPageMisses'),
          memoMissKeyAbsent: delta('memo', 'jitMissKeyAbsent'),
          memoMissInputChanged: delta('memo', 'jitMissInputChanged'),
          memoMissContextChanged: delta('memo', 'jitMissContextChanged'),
          memoMissTwoPageContentChanged: delta('memo', 'jitMissTwoPageContentChanged'),
          memoMissOutputCapacity: delta('memo', 'jitMissOutputCapacity'),
          memoMissOutputUnavailable: delta('memo', 'jitMissOutputUnavailable'),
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
          translationCallbackTimeMs: profileEnabled
            ? delta('callbackTiming', 'rawCompilerCallbackTimeMs') : null,
          hotPageEvidence: {
            hotPage,
            discoveryCandidatePage: profile.discoveryPage,
            sampledPageMatchesDiscovery: hotPage !== null && hotPage === profile.discoveryPage,
            sampleCadence: 'first 50 raw callbacks, then every 10000th raw callback',
            sampledCallbackCount: scope.samples.length,
            hottestSampledPageCount: samplesForHotPage.length,
            hottestSampledPageShare: scope.samples.length
              ? samplesForHotPage.length / scope.samples.length : null,
            topSampledPages,
            sampledPageInputBytes: samplesForHotPage.reduce((sum, sample) => sum + sample.len, 0),
            sampledSingleStepCallbacks: samplesForHotPage.filter(sample => sample.max_insns <= 1).length,
            nodePid: profile.nodePid,
            procMapsEntry: hotPageMap,
            samples: samplesForHotPage,
            exactSingleStepBypassCount: null,
            exactSingleStepBypassNote: 'The pinned ABI exposes install, writable, invalidation, and eviction diagnostics but not WafexExtCacheStats.single_step_bypasses; sampled max_insns and writable metadata are reported instead.',
          },
        } : null,
        npm: npmStart && npmEnd ? {
          translationCallbacks: npmEnd.translationCalls - npmStart.translationCalls,
          linkedMemoCallbackCalls: npmEnd.callbackTiming.linkedMemoCallbackCalls -
            npmStart.callbackTiming.linkedMemoCallbackCalls,
          linkedMemoCallbackTimeMs: npmEnd.callbackTiming.linkedMemoCallbackTimeMs -
            npmStart.callbackTiming.linkedMemoCallbackTimeMs,
          rawCompilerCallbackTimeMs: npmEnd.callbackTiming.rawCompilerCallbackTimeMs -
            npmStart.callbackTiming.rawCompilerCallbackTimeMs,
          webAssemblyModuleConstructs: npmEnd.callbackTiming.webAssemblyModuleConstructs -
            npmStart.callbackTiming.webAssemblyModuleConstructs,
          webAssemblyModuleConstructTimeMs: npmEnd.callbackTiming.webAssemblyModuleConstructTimeMs -
            npmStart.callbackTiming.webAssemblyModuleConstructTimeMs,
          webAssemblyInstanceConstructs: npmEnd.callbackTiming.webAssemblyInstanceConstructs -
            npmStart.callbackTiming.webAssemblyInstanceConstructs,
          webAssemblyInstanceConstructTimeMs: npmEnd.callbackTiming.webAssemblyInstanceConstructTimeMs -
            npmStart.callbackTiming.webAssemblyInstanceConstructTimeMs,
          linkedMemo: {
            hits: npmEnd.memo.hits - npmStart.memo.hits,
            misses: npmEnd.memo.misses - npmStart.memo.misses,
            bypasses: npmEnd.memo.bypasses - npmStart.memo.bypasses,
            capacityEvictions: npmEnd.memo.capacityEvictions - npmStart.memo.capacityEvictions,
            jitMissInputChanged: npmEnd.memo.jitMissInputChanged - npmStart.memo.jitMissInputChanged,
            jitMissKeyAbsent: npmEnd.memo.jitMissKeyAbsent - npmStart.memo.jitMissKeyAbsent,
            missBreakdown: npmEnd.memo.missBreakdown,
          },
          boundedModuleReuse: moduleReuseWindow(npmStart.boundedModuleReuse, npmEnd.boundedModuleReuse),
          instanceReuse: instanceReuseWindow(npmStart.instanceReuse, npmEnd.instanceReuse),
          sampledProcessTreePeakRssKiB: profile.npmPeakRssKiB,
        } : null,
      };
    };
    if (profileEnabled) {
      const nativeModule = WebAssembly.Module;
      const nativeInstance = WebAssembly.Instance;
      WebAssembly.Module = new Proxy(nativeModule, {
        get(target, key) { return Reflect.get(target, key, target); },
        construct(target, args) {
          if (!profile?.active) return Reflect.construct(target, args, target);
          const startedAt = performance.now();
          ++webAssemblyModuleConstructs;
          try {
            return Reflect.construct(target, args, target);
          } finally {
            webAssemblyModuleConstructTimeMs += performance.now() - startedAt;
          }
        },
      });
      WebAssembly.Instance = new Proxy(nativeInstance, {
        construct(target, args) {
          if (!profile?.active) return Reflect.construct(target, args, target);
          const startedAt = performance.now();
          ++webAssemblyInstanceConstructs;
          try {
            return Reflect.construct(target, args, target);
          } finally {
            webAssemblyInstanceConstructTimeMs += performance.now() - startedAt;
          }
        },
      });
    }
    vm = await createKernel({
      cols,
      rows,
      distro,
      initrd: launcher,
      assets: { baseUrl: location.origin + '/v0.1.0/' },
      memoryMiB: 512,
      net: false,
      vsock: false,
      allowModuleReuse: boundedModuleReuseEnabled,
      allowInstanceReuse: instanceReuseEnabled,
      log: () => {},
      extraImports(imports) {
        const raw = { ...imports.wafex };
        for (const name of ['compile_snapshot', 'compile_snapshot_2page']) {
          const compile = raw[name];
          raw[name] = (...args) => {
            calls++;
            const scope = profile?.active;
            let sample = null;
            let memoDisposition = null;
            if (singleStepExactBytesEnabled) {
              const cache = memo?.snapshot;
              if (cache) {
                memoDisposition = cache.misses > observedMemoMisses ? 'miss'
                  : cache.bypasses > observedMemoBypasses ? 'bypass' : 'unclassified';
                observedMemoMisses = cache.misses;
                observedMemoBypasses = cache.bypasses;
              }
            }
            if (scope) {
              if (scope.discoverPage) {
                const pc = typeof args[0] === 'bigint' ? args[0] : BigInt(args[0]);
                const pcPage = pc >> 12n;
                const key = pcPage.toString(16);
                scope.pcPageCalls.set(key, (scope.pcPageCalls.get(key) ?? 0) + 1);
              }
              if (calls <= scope.firstSampleEndCall || calls === scope.nextSampleCall) {
                if (calls === scope.nextSampleCall) scope.nextSampleCall += 10000;
                const pc = typeof args[0] === 'bigint' ? args[0] : BigInt(args[0]);
                const pcPage = pc >> 12n;
                const page = '0x' + pcPage.toString(16) + '000';
                scope.sampledPageCounts.set(page, (scope.sampledPageCounts.get(page) ?? 0) + 1);
                const length = Number(args[2]);
                const limit = Number(name === 'compile_snapshot_2page' ? args[9] : args[6]);
                sample = {
                  pc: '0x' + pc.toString(16),
                  page,
                  flags: name === 'compile_snapshot_2page' ? Number(args[10]) >>> 0 : null,
                  max_insns: limit,
                  len: length,
                  fnv1a32: hashInput(imports.env.memory, args[1], args[2]),
                  page2Fnv1a32: name === 'compile_snapshot_2page'
                    ? hashInput(imports.env.memory, args[4], args[5]) : null,
                  rawCallbackOrdinal: calls - scope.sampleStartCall,
                  memoDisposition,
                };
              }
            }
            let result;
            if (profile?.active) {
              const rawStartedAt = performance.now();
              try {
                result = compile(...args);
              } finally {
                rawCompilerCallbackTimeMs += performance.now() - rawStartedAt;
              }
            } else {
              result = compile(...args);
            }
            if (result >= 8) emitted++;
            if (scope && sample) {
              scope.samples.push({
                ...sample,
                linkedMemo: sample.memoDisposition ?? (name === 'compile_snapshot_2page' && !(sample.flags & 0x01000000)
                  ? 'bypass:branch-flag-off'
                  : sample.max_insns <= 1 && !singleStepExactBytesEnabled
                    ? 'bypass:single-instruction-limit'
                    : sample.max_insns <= 1
                      ? 'raw-compiler-callback; exact-byte mode miss/bypass'
                      : 'raw-compiler-callback; dispatch miss/bypass detail unavailable at this boundary'),
                effectiveWritable: readWafexDiagnostics()?.adapter?.effectiveWritable ?? null,
              });
              }
            return result;
          };
        }
        memo = withShadow(raw, () => imports.env.memory, {
          twoPage: true,
          branchHints: true,
          expanded: true,
          shortBlocks: true,
          singleStepExactBytes: singleStepExactBytesEnabled,
          trackMissBreakdown: profileEnabled,
        }, shadowCounts);
        if (profileEnabled) {
          for (const name of ['compile_snapshot', 'compile_snapshot_2page']) {
            const linked = memo.imports[name];
            if (typeof linked !== 'function') continue;
            memo.imports[name] = (...args) => {
              ++linkedMemoCallbackCalls;
              const startedAt = performance.now();
              try {
                return linked(...args);
              } finally {
                linkedMemoCallbackTimeMs += performance.now() - startedAt;
              }
            };
          }
        }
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
      boundedModuleReuse: vm.boundedModuleReuseStats ?? null,
      instanceReuse: vm.instanceReuseStats ?? null,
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
