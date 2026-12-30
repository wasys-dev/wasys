// SPDX-License-Identifier: MIT
// Minimal counter-only observer for the C3 real-app matrix. Never wraps memory helpers.
const state = {
  instances: [],
  seen: new WeakSet(),
  memory: null,
  compileCalls: 0,
  successfulRegions: 0,
  decodedX86Instructions: 0,
  decodedCountUnavailable: 0,
  instructionLimitCounts: Object.create(null),
  compilePcs: new Set(),
  workloadPcs: new Set(),
  workloadActive: false,
  limitOneCompileCalls: 0,
  phase: 'pre-ready',
  phasePcs: new Set(),
  phases: [],
  ready: null,
  maps: [],
  syscallTraceRows: [],
  pendingOutput: '',
};

function asNumber(value) {
  try {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : null;
  } catch {
    return null;
  }
}

function findMemory(value, depth, seen) {
  if (value instanceof WebAssembly.Memory) return value;
  if (!value || typeof value !== 'object' || depth > 5 || seen.has(value)) return null;
  seen.add(value);
  for (const child of Object.values(value)) {
    const memory = findMemory(child, depth + 1, seen);
    if (memory) return memory;
  }
  return null;
}

function rememberInstance(instance, imports) {
  if (!instance || state.seen.has(instance)) return;
  const exports = instance.exports;
  if (typeof exports?.kwfex_abi10_backend_stats !== 'function') return;
  state.seen.add(instance);
  state.instances.push({
    exports,
    memory: findMemory(imports, 0, new Set()) ?? findMemory(exports, 0, new Set()),
    names: Object.keys(exports),
  });
}

export function installAppBottleneckObserver() {
  const original = WebAssembly.Instance;
  try {
    WebAssembly.Instance = new Proxy(original, {
      construct(target, args) {
        const instance = Reflect.construct(target, args, target);
        rememberInstance(instance, args[1]);
        return instance;
      },
    });
  } catch {}
  for (const name of ['instantiate', 'instantiateStreaming']) {
    const originalFunction = WebAssembly[name];
    if (typeof originalFunction !== 'function') continue;
    try {
      WebAssembly[name] = async function (...args) {
        const result = await Reflect.apply(originalFunction, this, args);
        rememberInstance(result?.instance ?? result, args[1]);
        return result;
      };
    } catch {}
  }
}

function backendSnapshot() {
  const item = state.instances.at(-1);
  if (!item?.memory) return null;
  try {
    const pointer = Number(item.exports.kwfex_abi10_backend_stats());
    const values = new BigUint64Array(item.memory.buffer, pointer, 32);
    return {
      rawStatsWords: Array.from(values, (value) => value.toString()),
      dispatchRuns: Number(values[0]),
      guestBlocks: Number(values[1]),
      retiredInstructions: Number(values[2]),
      guestFaultStops: Number(values[3]),
      dispatcherEntries: Number(values[25]),
      directTailHits: Number(values[26]),
      tailResolveCalls: Number(values[27]),
      tailResolveHits: Number(values[28]),
      tailResolveMisses: Number(values[29]),
      backendCompiles: Number(values[14]),
      evictions: Number(values[16]),
      invalidations: Number(values[18]),
      activeSlots: Number(values[6]),
      installedSlots: Number(values[7]),
      releasedSlots: Number(values[8]),
    };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
}

function snapshot(phase) {
  const result = {
    phase,
    atMs: performance.now(),
    backend: backendSnapshot(),
    compileCalls: state.compileCalls,
    successfulRegions: state.successfulRegions,
    decodedX86Instructions: state.decodedX86Instructions,
    uniqueCompilePcCount: state.compilePcs.size,
    workloadUniqueCompilePcCount: state.workloadPcs.size,
    phaseUniqueCompilePcCount: state.phasePcs.size,
    limitOneCompileCalls: state.limitOneCompileCalls,
    instructionLimitCounts: { ...state.instructionLimitCounts },
  };
  state.phasePcs.clear();
  state.phases.push(result);
  return result;
}

function parseMapLine(line) {
  const match = /^([0-9a-f]+)-([0-9a-f]+)\s+([rwxps-]{4})\s+([0-9a-f]+)\s+\S+\s+\d+\s*(.*)$/i.exec(line);
  if (!match) return null;
  return {
    start: '0x' + match[1],
    end: '0x' + match[2],
    permissions: match[3],
    offset: '0x' + match[4],
    path: match[5].trim() || '[anonymous]',
  };
}

function observeLine(line) {
  if (line === 'WASYS_READY') {
    if (!state.ready) {
      state.ready = snapshot('WASYS_READY');
      state.phase = 'ready-to-workload';
    }
    return;
  }
  if (line.startsWith('C3_MAP|')) {
    try {
      const payload = JSON.parse(line.slice('C3_MAP|'.length));
      const mappings = (payload.raw ?? []).map(parseMapLine).filter(Boolean);
      state.maps.push({
        process: String(payload.process ?? 'unknown'),
        pid: Number(payload.pid ?? 0),
        mappings,
      });
    } catch {}
    return;
  }
  if (line.startsWith('C3_MAP_TEXT|')) {
    const rest = line.slice('C3_MAP_TEXT|'.length);
    const split = rest.indexOf('|');
    if (split < 1) return;
    const process = rest.slice(0, split);
    let pid = 0;
    let raw = rest.slice(split + 1);
    const pidSplit = raw.indexOf('|');
    if (pidSplit > 0 && /^\d+$/.test(raw.slice(0, pidSplit))) {
      pid = Number(raw.slice(0, pidSplit));
      raw = raw.slice(pidSplit + 1);
    }
    const mapping = parseMapLine(raw);
    if (!mapping) return;
    let item = state.maps.find((entry) => entry.process === process && entry.pid === pid);
    if (!item) {
      item = { process, pid, mappings: [] };
      state.maps.push(item);
    }
    item.mappings.push(mapping);
    return;
  }
  if (line.startsWith('C3_SYSCALL|')) {
    state.syscallTraceRows.push(line);
    return;
  }
  const marker = /^C3_PHASE\|([a-z0-9_-]+)\|([a-z0-9_-]+)/i.exec(line);
  if (marker) {
    const phase = marker[1] + '_' + marker[2];
    snapshot(phase);
    if (phase === 'runner_command_begin') {
      state.workloadPcs.clear();
      state.workloadActive = true;
    } else if (phase === 'runner_command_complete') {
      state.workloadActive = false;
    }
    state.phase = phase;
  }
}

export function observeAppBottleneckOutput(part) {
  state.pendingOutput += part;
  const lines = state.pendingOutput.split(/\r?\n/);
  state.pendingOutput = lines.pop() ?? '';
  for (const line of lines) observeLine(line.replaceAll('\r', ''));
}

export function wrapAppBottleneckImports(imports, raw) {
  state.memory = imports.env?.memory ?? null;
  for (const name of ['compile_snapshot', 'compile_snapshot_2page']) {
    const original = raw[name];
    if (typeof original !== 'function') continue;
    raw[name] = function (...args) {
      state.compileCalls++;
      try {
        const pc = '0x' + BigInt(args[0]).toString(16);
        state.compilePcs.add(pc);
        state.phasePcs.add(pc);
        if (state.workloadActive) state.workloadPcs.add(pc);
      } catch {}
      const limitIndex = name === 'compile_snapshot_2page' ? 9 : 6;
      const limit = asNumber(args[limitIndex]);
      if (limit !== null) {
        const key = String(limit);
        state.instructionLimitCounts[key] = (state.instructionLimitCounts[key] ?? 0) + 1;
        if (limit === 1) state.limitOneCompileCalls++;
      }
      const result = Reflect.apply(original, this, args);
      if (Number(result) >= 8) {
        state.successfulRegions++;
        const countIndex = name === 'compile_snapshot_2page' ? 6 : 3;
        try {
          const pointer = Number(args[countIndex]);
          if (!state.memory || !Number.isSafeInteger(pointer) || pointer < 0 ||
              pointer + 4 > state.memory.buffer.byteLength) throw new Error('decode counter unavailable');
          state.decodedX86Instructions += new DataView(state.memory.buffer).getUint32(pointer, true);
        } catch {
          state.decodedCountUnavailable++;
        }
      }
      return result;
    };
  }
}

export function finishAppBottleneckTelemetry() {
  return {
    backendAvailable: state.instances.length > 0 && backendSnapshot()?.dispatcherEntries !== undefined,
    backend: backendSnapshot(),
    ready: state.ready,
    phases: state.phases,
    compileCalls: state.compileCalls,
    successfulRegions: state.successfulRegions,
    decodedX86Instructions: state.decodedX86Instructions,
    decodedCountUnavailable: state.decodedCountUnavailable,
    uniqueCompilePcCount: state.compilePcs.size,
    workloadUniqueCompilePcCount: state.workloadPcs.size,
    limitOneCompileCalls: state.limitOneCompileCalls,
    instructionLimitCounts: { ...state.instructionLimitCounts },
    maps: state.maps,
    syscallTraceRows: state.syscallTraceRows,
    observer: { realm: 'worker', backendInstanceCount: state.instances.length },
    inputFingerprinting: false,
    invalidationReasonCountsAvailable: false,
    invalidationReasonEvidence: 'This observer names only aggregate invalidations at stats word 18. It retains all 32 raw stats words, but has no names or ABI documentation for invalidation-reason counters.',
    memoryFallbackCounterAvailable: false,
    memoryFallbackEvidence: 'The pinned guest ABI does not export WafexMemoryLoad slow-path counts; the helper import is not wrapped.',
    preRALowerCalls: null,
    preRALowerCallsEvidence: 'No preRA.lowerCalls counter is exposed by the pinned runtime or worker API.',
  };
}
