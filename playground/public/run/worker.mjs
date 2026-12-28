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
    const newProfileScope = ({sampleEnabled = false, samplePage = null} = {}) => ({
      calls: 0,
      requests: 0,
      emitted: 0,
      inputBytes: 0,
      compileMs: 0,
      maxCompileMs: 0,
      uniquePages: new Set(),
      pageCalls: new Map(),
      pcPageCalls: new Map(),
      entries: new Set(),
      repeatedPcCompiles: 0,
      samplePage,
      sampleEnabled,
      samplePageCalls: 0,
      preferWritableExecutable: profile.maps.some(line => {
        const match = line.match(/^[0-9a-f]+-[0-9a-f]+\s+(\S+)/i);
        return match?.[1].includes('w') && match[1].includes('x');
      }),
      singleInstructionRequests: 0,
      singleInstructionRawCalls: 0,
      samples: [],
    });
    const pcValue = (value) => {
      try {
        return BigInt.asUintN(64, typeof value === 'bigint' ? value : BigInt(value));
      } catch {
        return 0n;
      }
    };
    const profileInput = (name, args) => {
      const segments = [{ pc: pcValue(args[0]), length: args[2] }];
      if (name === 'compile_snapshot_2page' && Number(args[5]) > 0)
        segments.push({ pc: pcValue(args[3]), length: args[5] });
      let total = 0;
      const pages = new Set();
      for (const segment of segments) {
        const length = Number(segment.length);
        if (!Number.isSafeInteger(length) || length <= 0) continue;
        const first = segment.pc >> 12n;
        const last = (segment.pc + BigInt(length - 1)) >> 12n;
        for (let page = first; page <= last && page - first < 16n; page++) {
          pages.add(page.toString(16));
        }
        total += length;
      }
      const limitArg = name === 'compile_snapshot_2page' ? args[9] : args[6];
      return {
        pc: segments[0].pc,
        pcPage: (segments[0].pc >> 12n).toString(16),
        maxInsns: Number(limitArg),
        flags: name === 'compile_snapshot_2page' ? Number(args[10]) >>> 0 : null,
        length: Number(args[2]),
        bytes: total,
        pages: [...pages],
      };
    };
    const recordProfileInput = (scope, input) => {
      scope.inputBytes += input.bytes;
      for (const page of input.pages) {
        scope.uniquePages.add(page);
        scope.pageCalls.set(page, (scope.pageCalls.get(page) ?? 0) + 1);
      }
      scope.pcPageCalls.set(input.pcPage, (scope.pcPageCalls.get(input.pcPage) ?? 0) + 1);
      if (input.maxInsns === 1) scope.singleInstructionRawCalls++;
      const key = input.pc.toString(16);
      if (scope.entries.has(key)) scope.repeatedPcCompiles++;
      else scope.entries.add(key);
    };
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
    const readMemoCounters = () => {
      const snapshot = memo?.snapshot;
      if (!snapshot) return null;
      return Object.fromEntries([
        'hits', 'branchHintHits', 'misses', 'bypasses', 'twoPageMisses', 'twoPageBypasses',
        'branchHintMisses', 'branchHintBypasses', 'jitMissKeyAbsent', 'jitMissInputChanged',
        'jitMissContextChanged', 'jitMissTwoPageContentChanged', 'jitMissOutputCapacity',
        'jitMissOutputUnavailable',
      ].map(key => [key, snapshot[key]]));
    };
    const memoDecision = (before, after, status, name, args) => {
      if (!before || !after) return 'memo-stats-unavailable';
      if (after.hits > before.hits) {
        return after.branchHintHits > before.branchHintHits ? 'hit:branch-hint' : 'hit';
      }
      if (after.bypasses > before.bypasses || after.twoPageBypasses > before.twoPageBypasses ||
          after.branchHintBypasses > before.branchHintBypasses) {
        if (name === 'compile_snapshot_2page' && !(Number(args[10]) & 1)) return 'bypass:branch-flag-off';
        const limit = Number(name === 'compile_snapshot_2page' ? args[9] : args[6]);
        if (limit <= 1) return 'bypass:single-instruction-limit';
        return 'bypass:linked-context-ineligible';
      }
      for (const [key, label] of [
        ['jitMissKeyAbsent', 'key-absent'],
        ['jitMissInputChanged', 'input-changed'],
        ['jitMissContextChanged', 'context-changed'],
        ['jitMissTwoPageContentChanged', 'second-page-changed'],
        ['jitMissOutputCapacity', 'output-capacity'],
        ['jitMissOutputUnavailable', 'output-unavailable'],
      ]) {
        if (after[key] > before[key]) return `miss:${label}`;
      }
      if (after.misses > before.misses || after.twoPageMisses > before.twoPageMisses) {
        return Number(status) === 5 ? 'miss:branch-page-request' : 'miss:compiler-result-not-cacheable';
      }
      return 'no-linked-memo-counter-change';
    };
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
        profile.active = newProfileScope();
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
          sampleEnabled: true,
          samplePage: profile.discoveryPage ? BigInt(profile.discoveryPage) : null,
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
      const pageHotspots = scope ? [...scope.pageCalls.entries()]
        .map(([page, pageCalls]) => ({ page: '0x' + page + '000', compileCalls: pageCalls }))
        .sort((a, b) => b.compileCalls - a.compileCalls)
        .slice(0, 12) : [];
      const hotPage = pageHotspots[0]?.page ?? null;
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
          compileCalls: scope.calls,
          linkedMemoRequests: scope.requests,
          emitted: scope.emitted,
          inputBytes: scope.inputBytes,
          translateMs: scope.compileMs,
          maxTranslateMs: scope.maxCompileMs,
          uniqueGuestPages: scope.uniquePages.size,
          uniqueGuestEntries: scope.entries.size,
          repeatedPcCompiles: scope.repeatedPcCompiles,
          singleInstructionRequests: scope.singleInstructionRequests,
          singleInstructionRawCalls: scope.singleInstructionRawCalls,
          pageHotspots,
          hotPageEvidence: {
            hotPage,
            sampledPage: scope.samplePage === null ? null : '0x' + scope.samplePage.toString(16),
            samplePageMatchesHotPage: scope.samplePage !== null &&
              ('0x' + scope.samplePage.toString(16)) === hotPage,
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
            const input = scope ? profileInput(name, args) : null;
            if (scope) {
              scope.calls++;
              recordProfileInput(scope, input);
            }
            const started = scope ? performance.now() : 0;
            try {
              const result = compile(...args);
              if (result >= 8) {
                emitted++;
                if (scope) scope.emitted++;
              }
              return result;
            } finally {
              if (scope) {
                const ms = performance.now() - started;
                scope.compileMs += ms;
                if (ms > scope.maxCompileMs) scope.maxCompileMs = ms;
              }
            }
          };
        }
        memo = createLinkedMemo(raw, () => imports.env.memory, {
          twoPage: true,
          branchHints: true,
          expanded: true,
          shortBlocks: true,
        });
        const linkedImports = memo.imports;
        imports.wafex = { ...linkedImports };
        for (const name of ['compile_snapshot', 'compile_snapshot_2page']) {
          const dispatch = linkedImports[name];
          if (typeof dispatch !== 'function') continue;
          imports.wafex[name] = (...args) => {
            const scope = profile?.active;
            let sample = null;
            let before = null;
            let pc = 0n;
            let page = '';
            let limit = 0;
            if (scope) {
              scope.requests++;
              limit = Number(name === 'compile_snapshot_2page' ? args[9] : args[6]);
              if (limit === 1) {
                scope.singleInstructionRequests++;
              }
              if (scope.sampleEnabled && scope.samplePage === null && limit === 1) {
                pc = pcValue(args[0]);
                const pageBase = (pc >> 12n) << 12n;
                const mapEntry = scope.preferWritableExecutable ? mapEntryForPage(pageBase) : null;
                const permissions = mapEntry?.match(/^[0-9a-f]+-[0-9a-f]+\s+(\S+)/i)?.[1];
                const writableExecutable = permissions?.includes('w') && permissions.includes('x');
                if (!scope.preferWritableExecutable || writableExecutable) scope.samplePage = pageBase;
              }
              if (scope.sampleEnabled && scope.samplePage !== null) {
                if (pc === 0n) pc = pcValue(args[0]);
                const pageBase = (pc >> 12n) << 12n;
                if (pageBase === scope.samplePage) {
                  scope.samplePageCalls++;
                  if (scope.samplePageCalls <= 50 || scope.samplePageCalls % 10000 === 0) {
                    before = readMemoCounters();
                    page = pageBase.toString(16);
                    sample = {
                      pc: '0x' + pc.toString(16),
                      page: '0x' + page,
                      flags: name === 'compile_snapshot_2page' ? Number(args[10]) >>> 0 : null,
                      max_insns: limit,
                      len: Number(args[2]),
                      fnv1a32: hashInput(imports.env.memory, args[1], args[2]),
                      page2Fnv1a32: name === 'compile_snapshot_2page'
                        ? hashInput(imports.env.memory, args[4], args[5]) : null,
                      pageCall: scope.samplePageCalls,
                    };
                  }
                }
              }
            }
            const status = dispatch(...args);
            if (sample) {
              scope.samples.push({
                ...sample,
                linkedMemo: memoDecision(before, readMemoCounters(), status, name, args),
                effectiveWritable: readWafexDiagnostics()?.adapter?.effectiveWritable ?? null,
              });
            }
            return status;
          };
        }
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
