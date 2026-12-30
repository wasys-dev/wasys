// SPDX-License-Identifier: MIT
// Diagnostic-only observer loaded only by the Actions probe runner.
const observerRealm = typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope
  ? 'worker'
  : 'non-worker';
const state = {
  instances: [],
  seenInstances: new WeakSet(),
  compileCalls: 0,
  compiledRegions: 0,
  decodedInstructions: 0,
  decodedInstructionCountsAvailable: true,
  compilePcs: new Set(),
  phasePcs: new Set(),
  activePhase: 'pre-ready',
  perPc: new Map(),
  phaseTotals: new Map(),
  maps: [],
  symbols: Object.create(null),
  phases: [],
  pendingOutput: '',
  ready: null,
  memory: null,
};

function argNumber(value) {
  try {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : null;
  } catch {
    return null;
  }
}

function inputParts(name, args) {
  try {
    if (!state.memory) return null;
    const buffer = state.memory.buffer;
    const firstPointer = argNumber(args[1]);
    const firstLength = argNumber(args[2]);
    if (firstPointer === null || firstLength === null || firstPointer < 0 || firstLength < 0 || firstPointer + firstLength > buffer.byteLength)
      return null;
    const parts = [new Uint8Array(buffer, firstPointer, firstLength)];
    if (name === 'compile_snapshot_2page') {
      const secondPointer = argNumber(args[4]);
      const secondLength = argNumber(args[5]);
      if (secondPointer === null || secondLength === null || secondPointer < 0 || secondLength < 0 || secondPointer + secondLength > buffer.byteLength)
        return null;
      parts.push(new Uint8Array(buffer, secondPointer, secondLength));
    }
    return parts;
  } catch {
    return null;
  }
}

function inputDigest(parts) {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  const feed = (byte) => {
    a = Math.imul(a ^ byte, 0x01000193) >>> 0;
    b = (Math.imul(b ^ byte, 0x85ebca6b) + 0xc2b2ae35) >>> 0;
  };
  feed(parts.length & 0xff);
  for (const part of parts) {
    let length = part.length;
    for (let index = 0; index < 4; index++) {
      feed(length & 0xff);
      length >>>= 8;
    }
    for (const byte of part) feed(byte);
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

function exactPartsEqual(first, current) {
  if (first.length !== current.length) return false;
  for (let partIndex = 0; partIndex < first.length; partIndex++) {
    if (first[partIndex].length !== current[partIndex].length) return false;
    for (let byteIndex = 0; byteIndex < first[partIndex].length; byteIndex++)
      if (first[partIndex][byteIndex] !== current[partIndex][byteIndex]) return false;
  }
  return true;
}

function pcRecord(pc) {
  let record = state.perPc.get(pc);
  if (!record) {
    record = {
      pc,
      compileCalls: 0,
      compiledRegions: 0,
      decodedInstructions: 0,
      decodedSamples: 0,
      minDecodedInstructions: null,
      maxDecodedInstructions: null,
      compileResults: Object.create(null),
      instructionLimits: Object.create(null),
      compileFlags: Object.create(null),
      identicalInputRepeats: 0,
      changedInputRepeats: 0,
      inputUnavailable: 0,
      firstInputDigest: null,
      lastInputDigest: null,
      firstInputParts: null,
      phaseCounts: Object.create(null),
    };
    state.perPc.set(pc, record);
  }
  return record;
}

function bump(object, key) {
  const name = String(key);
  object[name] = (object[name] ?? 0) + 1;
}

function phaseRecord(name) {
  let record = state.phaseTotals.get(name);
  if (!record) {
    record = { phase: name, compileCalls: 0, compiledRegions: 0, decodedInstructions: 0, uniquePcs: new Set() };
    state.phaseTotals.set(name, record);
  }
  return record;
}

function observeMapLine(line) {
  try {
    const payload = JSON.parse(line.slice('C3_MAP|'.length));
    const mappings = [];
    for (const raw of payload.raw ?? []) {
      const match = /^([0-9a-f]+)-([0-9a-f]+)\s+([rwxps-]{4})\s+([0-9a-f]+)\s+\S+\s+\d+\s*(.*)$/i.exec(raw);
      if (!match) continue;
      mappings.push({
        start: '0x' + match[1],
        end: '0x' + match[2],
        permissions: match[3],
        offset: '0x' + match[4],
        path: match[5].trim() || '[anonymous]',
      });
    }
    state.maps.push({ process: String(payload.process ?? 'unknown'), pid: Number(payload.pid ?? 0), mappings });
  } catch {}
}

function findMemory(value, depth = 0, seen = new Set()) {
  if (value instanceof WebAssembly.Memory) return value;
  if (!value || typeof value !== 'object' || depth > 5 || seen.has(value)) return null;
  seen.add(value);
  for (const child of Object.values(value)) {
    const result = findMemory(child, depth + 1, seen);
    if (result) return result;
  }
  return null;
}

function rememberInstance(instance, imports) {
  if (!instance || state.seenInstances.has(instance)) return;
  const exports = instance.exports;
  if (typeof exports?.kwfex_abi10_backend_stats !== 'function') return;
  state.seenInstances.add(instance);
  state.instances.push({
    exports,
    memory: findMemory(imports) ?? findMemory(exports),
    exportNames: Object.keys(exports),
  });
}

function installInstanceObserver() {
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
}

function installInstantiateObserver(name) {
  const original = WebAssembly[name];
  if (typeof original !== 'function') return;
  try {
    WebAssembly[name] = async function (...args) {
      const result = await Reflect.apply(original, this, args);
      const instance = result?.instance ?? result;
      rememberInstance(instance, args[1]);
      return result;
    };
  } catch {}
}

export function installRegionProbeObserver() {
  installInstanceObserver();
  installInstantiateObserver('instantiate');
  installInstantiateObserver('instantiateStreaming');
}

function backendSnapshot() {
  const candidate = state.instances.at(-1);
  if (!candidate || !candidate.memory) return null;
  try {
    const backendPointer = Number(candidate.exports.kwfex_abi10_backend_stats());
    const backend = new BigUint64Array(candidate.memory.buffer, backendPointer, 32);
    let chain = null;
    if (typeof candidate.exports.kwfex_abi10_cir_chain_stats === 'function') {
      const chainPointer = Number(candidate.exports.kwfex_abi10_cir_chain_stats());
      const values = new BigUint64Array(candidate.memory.buffer, chainPointer, 4);
      chain = {
        mode: Number(values[0]),
        chainHits: Number(values[1]),
        chainHintHits: Number(values[2]),
        crossPageHits: Number(values[3]),
      };
    }
    return {
      dispatchRuns: Number(backend[0]),
      guestBlocks: Number(backend[1]),
      retiredInstructions: Number(backend[2]),
      guestFaults: Number(backend[3]),
      guestSyscalls: Number(backend[4]),
      unsupportedExits: Number(backend[5]),
      dispatcherEntries: Number(backend[25]),
      directTailHits: Number(backend[26]),
      tailResolveCalls: Number(backend[27]),
      tailResolveHits: Number(backend[28]),
      tailResolveMisses: Number(backend[29]),
      activeSlots: Number(backend[6]),
      installedSlots: Number(backend[7]),
      releasedSlots: Number(backend[8]),
      jitHits: Number(backend[12]),
      jitMisses: Number(backend[13]),
      jitCompiles: Number(backend[14]),
      evictions: Number(backend[16]),
      invalidations: Number(backend[18]),
      chain,
      exportNames: candidate.exportNames,
    };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
}

function snapshot(phase) {
  const record = {
    phase,
    atMs: performance.now(),
    backend: backendSnapshot(),
    compileCalls: state.compileCalls,
    compiledRegions: state.compiledRegions,
    decodedInstructions: state.decodedInstructions,
    phaseUniquePcs: [...state.phasePcs].sort(),
    uniqueCompilePcCount: state.compilePcs.size,
    symbols: Object.fromEntries(Object.entries(state.symbols).map(([name, value]) => [name, '0x' + value.toString(16)])),
  };
  state.phasePcs.clear();
  state.phases.push(record);
  return record;
}

function observeLine(line) {
  if (line === 'WASYS_READY') {
    if (!state.ready) {
      state.ready = snapshot('WASYS_READY');
      state.activePhase = 'ready-to-workload';
    }
    return;
  }
  if (line.startsWith('C3_MAP|')) {
    observeMapLine(line);
    return;
  }
  if (line.startsWith('C3_SYMBOLS|')) {
    for (const item of line.slice('C3_SYMBOLS|'.length).split('|')) {
      const equal = item.indexOf('=');
      if (equal < 1) continue;
      const raw = item.slice(equal + 1);
      if (/^0x[0-9a-f]+$/i.test(raw)) state.symbols[item.slice(0, equal)] = BigInt(raw);
    }
    return;
  }
  const phase = /^C3_PHASE\|([a-z0-9_-]+)\|([a-z0-9_-]+)/i.exec(line);
  if (phase) {
    const label = `${phase[1]}_${phase[2]}`;
    snapshot(label);
    if (phase[2].endsWith('_begin')) state.activePhase = `${phase[1]}_${phase[2].slice(0, -6)}`;
    else if (phase[2].endsWith('_complete')) state.activePhase = `${phase[1]}_after_${phase[2].slice(0, -9)}`;
    else state.activePhase = label;
  }
}

export function observeRegionProbeOutput(part) {
  state.pendingOutput += part;
  const lines = state.pendingOutput.split(/\r?\n/);
  state.pendingOutput = lines.pop() ?? '';
  for (const line of lines) observeLine(line.replaceAll('\r', ''));
}

export function wrapRegionProbeImports(imports, raw) {
  state.memory = imports.env?.memory ?? null;
  for (const name of ['compile_snapshot', 'compile_snapshot_2page']) {
    const compile = raw[name];
    if (typeof compile !== 'function') continue;
    raw[name] = function (...args) {
      state.compileCalls++;
      let pc;
      try {
        pc = '0x' + BigInt(args[0]).toString(16);
        state.compilePcs.add(pc);
        state.phasePcs.add(pc);
      } catch {}
      const perPc = pc === undefined ? null : pcRecord(pc);
      const activePhase = state.activePhase;
      const phase = phaseRecord(activePhase);
      phase.compileCalls++;
      if (pc !== undefined) phase.uniquePcs.add(pc);
      if (perPc) {
        perPc.compileCalls++;
        const phaseCount = perPc.phaseCounts[activePhase] ??= { compileCalls: 0, compiledRegions: 0, decodedInstructions: 0 };
        phaseCount.compileCalls++;
        const limitIndex = name === 'compile_snapshot_2page' ? 9 : 6;
        const limit = argNumber(args[limitIndex]);
        if (limit !== null) bump(perPc.instructionLimits, limit);
        if (name === 'compile_snapshot_2page') {
          const flags = argNumber(args[10]);
          if (flags !== null) bump(perPc.compileFlags, '0x' + (flags >>> 0).toString(16));
        }
        const parts = inputParts(name, args);
        if (!parts) perPc.inputUnavailable++;
        else {
          const digest = inputDigest(parts);
          perPc.lastInputDigest = digest;
          if (perPc.firstInputDigest === null) {
            perPc.firstInputDigest = digest;
            perPc.firstInputParts = parts.map((part) => part.slice());
          } else if (digest === perPc.firstInputDigest && exactPartsEqual(perPc.firstInputParts, parts)) {
            perPc.identicalInputRepeats++;
          } else {
            perPc.changedInputRepeats++;
          }
        }
      }
      const result = Reflect.apply(compile, this, args);
      if (perPc) bump(perPc.compileResults, Number(result));
      if (Number(result) >= 8) {
        state.compiledRegions++;
        phase.compiledRegions++;
        if (perPc) {
          perPc.compiledRegions++;
          perPc.phaseCounts[activePhase].compiledRegions++;
        }
        const countIndex = name === 'compile_snapshot_2page' ? 6 : 3;
        try {
          const countPointer = Number(args[countIndex]);
          if (!state.memory || !Number.isSafeInteger(countPointer) || countPointer < 0 || countPointer + 4 > state.memory.buffer.byteLength)
            throw new Error('decoded count pointer unavailable');
          const decoded = new DataView(state.memory.buffer).getUint32(countPointer, true);
          state.decodedInstructions += decoded;
          phase.decodedInstructions += decoded;
          if (perPc) {
            perPc.decodedInstructions += decoded;
            perPc.decodedSamples++;
            perPc.minDecodedInstructions = perPc.minDecodedInstructions === null ? decoded : Math.min(perPc.minDecodedInstructions, decoded);
            perPc.maxDecodedInstructions = perPc.maxDecodedInstructions === null ? decoded : Math.max(perPc.maxDecodedInstructions, decoded);
            perPc.phaseCounts[activePhase].decodedInstructions += decoded;
          }
        } catch {
          state.decodedInstructionCountsAvailable = false;
        }
      }
      return result;
    };
  }
}

export function finishRegionProbeTelemetry() {
  const perPc = [...state.perPc.values()].map((record) => {
    const { firstInputParts, ...publicRecord } = record;
    return {
      ...publicRecord,
      averageDecodedInstructions: record.decodedSamples > 0 ? record.decodedInstructions / record.decodedSamples : null,
    };
  }).sort((left, right) => left.pc.localeCompare(right.pc));
  const phaseTotals = [...state.phaseTotals.values()].map((phase) => ({
    phase: phase.phase,
    compileCalls: phase.compileCalls,
    compiledRegions: phase.compiledRegions,
    decodedInstructions: phase.decodedInstructions,
    uniqueCompilePcCount: phase.uniquePcs.size,
  }));
  return {
    backendAvailable: state.instances.length > 0 && backendSnapshot()?.dispatcherEntries !== undefined,
    backend: backendSnapshot(),
    ready: state.ready,
    phases: state.phases,
    compileCalls: state.compileCalls,
    compiledRegions: state.compiledRegions,
    decodedInstructions: state.decodedInstructions,
    decodedInstructionCountsAvailable: state.decodedInstructionCountsAvailable,
    uniqueCompilePcs: [...state.compilePcs].sort(),
    perPc,
    phaseTotals,
    maps: state.maps,
    inputDigestMetadata: {
      fingerprint: 'two-lane 64-bit non-cryptographic digest over the complete compile input byte ranges',
      stabilityClassification: 'a matching fingerprint is followed by exact byte-for-byte comparison against the first input at that PC',
      repeatReference: 'each repeat is compared with the first observed input at the same guest PC',
    },
    compileArgumentMetadata: {
      compileSnapshotInstructionLimitArgument: 6,
      compileSnapshotFlagsArgument: null,
      compileSnapshot2PageInstructionLimitArgument: 9,
      compileSnapshot2PageFlagsArgument: 10,
      writablePageArgumentAvailable: false,
    },
    memoryFallbackCounterAvailable: false,
    memoryFallbackCounterEvidence: 'the current guest ABI exports backend dispatch counters but does not expose WafexMemoryLoad slow-path counts; helper import wrapping is omitted to avoid changing guest behavior',
    symbols: Object.fromEntries(Object.entries(state.symbols).map(([name, value]) => [name, '0x' + value.toString(16)])),
    observer: {
      realm: observerRealm,
      instanceCount: state.instances.length,
      exportNames: state.instances.map((entry) => entry.exportNames),
    },
  };
}
