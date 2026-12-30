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
      if (Number(result) >= 8) {
        state.compiledRegions++;
        const countIndex = name === 'compile_snapshot_2page' ? 6 : 3;
        try {
          const countPointer = Number(args[countIndex]);
          if (!state.memory || !Number.isSafeInteger(countPointer) || countPointer < 0 || countPointer + 4 > state.memory.buffer.byteLength)
            throw new Error('decoded count pointer unavailable');
          state.decodedInstructions += new DataView(state.memory.buffer).getUint32(countPointer, true);
        } catch {
          state.decodedInstructionCountsAvailable = false;
        }
      }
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
    compiledRegions: state.compiledRegions,
    decodedInstructions: state.decodedInstructions,
    decodedInstructionCountsAvailable: state.decodedInstructionCountsAvailable,
    uniqueCompilePcs: [...state.compilePcs].sort(),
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
