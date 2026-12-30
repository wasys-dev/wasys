// SPDX-License-Identifier: MIT
// Diagnostic-only observer loaded only by the Actions probe runner.
const state = {
  instances: [],
  seenInstances: new WeakSet(),
  compileCalls: 0,
  emittedBlocks: 0,
  compilePcs: new Set(),
  phasePcs: new Set(),
  slowMemoryFallbacks: 0,
  memoryFallbackObserverInstalled: false,
  wrappedFallbackFunctions: new WeakSet(),
  fallbackBySite: Object.create(null),
  framePcReads: 0,
  symbols: Object.create(null),
  phases: [],
  pendingOutput: '',
  ready: null,
  memory: null,
};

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

function wrapMemoryLoadImports(imports, depth = 0, seen = new Set()) {
  if (!imports || typeof imports !== 'object' || depth > 6 || seen.has(imports)) return;
  seen.add(imports);
  state.memory ??= findMemory(imports);
  for (const [key, value] of Object.entries(imports)) {
    if (typeof value === 'function' && ['WafexMemoryLoad', 'WafexMemoryLoadVector'].includes(key)) {
      if (state.wrappedFallbackFunctions.has(value)) {
        state.memoryFallbackObserverInstalled = true;
        continue;
      }
      const name = key;
      const wrapped = function (...args) {
        state.slowMemoryFallbacks++;
        const site = siteForPc(accessPc(state.memory, args[1]));
        const bucket = name === 'WafexMemoryLoadVector' ? `vector:${site}` : site;
        state.fallbackBySite[bucket] = (state.fallbackBySite[bucket] ?? 0) + 1;
        return Reflect.apply(value, this, args);
      };
      try {
        imports[key] = wrapped;
        if (imports[key] === wrapped) {
          state.wrappedFallbackFunctions.add(wrapped);
          state.memoryFallbackObserverInstalled = true;
        }
      } catch {}
    } else if (value && typeof value === 'object' && !(value instanceof WebAssembly.Memory)) {
      wrapMemoryLoadImports(value, depth + 1, seen);
    }
  }
}

function hasMemoryLoadImport(module) {
  try {
    return WebAssembly.Module.imports(module).some(({ name }) =>
      name === 'WafexMemoryLoad' || name === 'WafexMemoryLoadVector',
    );
  } catch {
    return false;
  }
}

function installInstanceObserver() {
  const original = WebAssembly.Instance;
  try {
    WebAssembly.Instance = new Proxy(original, {
      construct(target, args) {
        if (hasMemoryLoadImport(args[0])) wrapMemoryLoadImports(args[1]);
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
      if (name === 'instantiate' && hasMemoryLoadImport(args[0])) wrapMemoryLoadImports(args[1]);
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

function accessPc(memory, frame) {
  try {
    const offset = Number(frame) + 4160;
    if (!memory || !Number.isSafeInteger(offset) || offset < 0 || offset + 8 > memory.buffer.byteLength)
      return null;
    state.framePcReads++;
    return new DataView(memory.buffer).getBigUint64(offset, true);
  } catch {
    return null;
  }
}

function siteForPc(pc) {
  if (pc === null) return 'unreadable';
  for (const [name, start] of Object.entries(state.symbols)) {
    if (!name.endsWith('_begin')) continue;
    const endName = name.slice(0, -6) + '_end';
    const end = state.symbols[endName];
    if (end !== undefined && pc >= start && pc < end) return name.slice(0, -6);
  }
  return 'other';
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
    emittedBlocks: state.emittedBlocks,
    phaseUniquePcs: [...state.phasePcs].sort(),
    uniqueCompilePcCount: state.compilePcs.size,
    slowMemoryFallbacks: state.slowMemoryFallbacks,
    fallbackBySite: { ...state.fallbackBySite },
    framePcReads: state.framePcReads,
    symbols: Object.fromEntries(Object.entries(state.symbols).map(([name, value]) => [name, '0x' + value.toString(16)])),
  };
  state.phasePcs.clear();
  state.phases.push(record);
  return record;
}

function observeLine(line) {
  if (line === 'WASYS_READY') {
    if (!state.ready) state.ready = snapshot('WASYS_READY');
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
  if (phase) snapshot(`${phase[1]}_${phase[2]}`);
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
      const result = Reflect.apply(compile, this, args);
      if (Number(result) >= 8) state.emittedBlocks++;
      return result;
    };
  }
}

export function finishRegionProbeTelemetry() {
  return {
    backendAvailable: state.instances.length > 0 && backendSnapshot()?.dispatcherEntries !== undefined,
    backend: backendSnapshot(),
    ready: state.ready,
    phases: state.phases,
    compileCalls: state.compileCalls,
    emittedBlocks: state.emittedBlocks,
    uniqueCompilePcs: [...state.compilePcs].sort(),
    slowMemoryFallbacks: state.slowMemoryFallbacks,
    memoryFallbackObserverInstalled: state.memoryFallbackObserverInstalled,
    fallbackBySite: { ...state.fallbackBySite },
    framePcReads: state.framePcReads,
    loadAccessPcOffset: 4160,
    symbols: Object.fromEntries(Object.entries(state.symbols).map(([name, value]) => [name, '0x' + value.toString(16)])),
    observer: {
      instanceCount: state.instances.length,
      exportNames: state.instances.map((entry) => entry.exportNames),
    },
  };
}
