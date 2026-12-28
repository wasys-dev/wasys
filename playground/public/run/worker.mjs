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
    const profile = profileEnabled ? { active: null, points: {}, lineBuffer: '', scopes: {} } : null;
    const newProfileScope = () => ({
      calls: 0,
      emitted: 0,
      inputBytes: 0,
      compileMs: 0,
      maxCompileMs: 0,
      uniquePages: new Set(),
      pageCalls: new Map(),
      entries: new Map(),
      repeatedPcCompiles: 0,
      identicalSourceRepeats: 0,
      changedSourceRecompiles: 0,
    });
    const pcValue = (value) => {
      try {
        return BigInt.asUintN(64, typeof value === 'bigint' ? value : BigInt(value));
      } catch {
        return 0n;
      }
    };
    const profileInput = (name, args, memory) => {
      const segments = [{ pc: pcValue(args[0]), ptr: args[1], length: args[2] }];
      if (name === 'compile_snapshot_2page' && Number(args[5]) > 0)
        segments.push({ pc: pcValue(args[3]), ptr: args[4], length: args[5] });
      let h1 = 0x811c9dc5,
        h2 = 0x9e3779b9,
        total = 0,
        readable = true;
      for (const segment of segments) {
        const length = Number(segment.length);
        const ptr = Number(segment.ptr);
        if (!Number.isSafeInteger(length) || length < 0 || !Number.isSafeInteger(ptr) || ptr < 0 ||
            ptr + length > memory.buffer.byteLength) {
          readable = false;
          continue;
        }
        h1 = Math.imul(h1 ^ Number(segment.pc & 0xffffffffn), 0x01000193);
        h2 = Math.imul(h2 ^ Number((segment.pc >> 32n) & 0xffffffffn), 0x85ebca6b);
        const bytes = new Uint8Array(memory.buffer, ptr, length);
        for (const byte of bytes) {
          h1 = Math.imul(h1 ^ byte, 0x01000193);
          h2 = Math.imul(h2 ^ (byte + 1), 0xc2b2ae35);
        }
        total += length;
      }
      return {
        pc: segments[0].pc,
        bytes: total,
        fingerprint: readable ? `${h1 >>> 0}:${h2 >>> 0}:${total}` : null,
        pages: segments.filter((segment) => Number(segment.length) > 0)
          .map((segment) => (segment.pc >> 12n).toString(16)),
      };
    };
    const recordProfileInput = (scope, input) => {
      scope.calls++;
      scope.inputBytes += input.bytes;
      for (const page of input.pages) {
        scope.uniquePages.add(page);
        scope.pageCalls.set(page, (scope.pageCalls.get(page) ?? 0) + 1);
      }
      const key = input.pc.toString(16);
      const prior = scope.entries.get(key);
      if (prior) {
        scope.repeatedPcCompiles++;
        if (input.fingerprint && prior.fingerprints.has(input.fingerprint)) scope.identicalSourceRepeats++;
        else if (input.fingerprint) scope.changedSourceRecompiles++;
        if (input.fingerprint) prior.fingerprints.add(input.fingerprint);
      } else {
        scope.entries.set(key, { fingerprints: new Set(input.fingerprint ? [input.fingerprint] : []) });
      }
    };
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
          capacityEvictions: cache.capacityEvictions,
          bytes: cache.bytes,
        } : null,
        jit: runtimeStats?.jit ?? null,
        slots: vm?.slotStats ?? null,
      };
    };
    const profileLine = (line) => {
      if (!profile) return;
      const clean = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim();
      if (clean === 'WASYS_NODE_STEP_BEGIN 100000') {
        profile.points.sum100000Start = profilePoint();
        profile.active = newProfileScope();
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
      return {
        schema: 'node-ready-profile-v1',
        points: profile.points,
        windowDelta: {
          webAssemblyCompileMs: delta('jit', 'compileMs'),
          webAssemblyBlocksCompiled: delta('jit', 'blocksCompiled'),
          memoHits: delta('memo', 'hits'),
          memoBranchHintHits: delta('memo', 'branchHintHits'),
          memoCapacityEvictions: delta('memo', 'capacityEvictions'),
          slotInstalls: delta('slots', 'installed'),
          slotReleases: delta('slots', 'released'),
        },
        sum100000: scope ? {
          compileCalls: scope.calls,
          emitted: scope.emitted,
          inputBytes: scope.inputBytes,
          translateMs: scope.compileMs,
          maxTranslateMs: scope.maxCompileMs,
          uniqueGuestPages: scope.uniquePages.size,
          uniqueGuestEntries: scope.entries.size,
          repeatedPcCompiles: scope.repeatedPcCompiles,
          identicalSourceRepeats: scope.identicalSourceRepeats,
          changedSourceRecompiles: scope.changedSourceRecompiles,
          pageHotspots,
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
            const input = scope ? profileInput(name, args, imports.env.memory) : null;
            if (scope) recordProfileInput(scope, input);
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
