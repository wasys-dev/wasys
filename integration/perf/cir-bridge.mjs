// SPDX-License-Identifier: MIT
const CIR3_MIN_BYTES = 40;
const CIR3_MAGIC = [0x43, 0x49, 0x52, 0x33];
const TIMING_SAMPLE_LIMIT = 4096;

function u32(value) {
  return typeof value === 'bigint' ? Number(value) : (Number(value) >>> 0);
}

function asU64(value) {
  return typeof value === 'bigint' ? value : BigInt(value);
}

function nowMs() {
  try {
    const value = globalThis.performance?.now?.();
    if (Number.isFinite(value)) return value;
  } catch {}
  return Date.now();
}

function addCount(record, reason) {
  record[reason] = (record[reason] ?? 0) + 1;
}

function inputBytes(memory, ptr, length) {
  const len = u32(length);
  return new Uint8Array(memory.buffer, u32(ptr), len).slice();
}

function setDecoded(memory, countPtr, count) {
  if (u32(countPtr) !== 0) new DataView(memory.buffer).setUint32(u32(countPtr), u32(count), true);
}

function copyOutput(memory, output, capacity, bytes, countPtr, decoded) {
  const cap = u32(capacity);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > cap) return 0;
  new Uint8Array(memory.buffer, u32(output), bytes.byteLength).set(bytes);
  setDecoded(memory, countPtr, decoded);
  return bytes.byteLength;
}

function isValidCir3(bytes, pc) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < CIR3_MIN_BYTES) return false;
  for (let i = 0; i < CIR3_MAGIC.length; ++i) {
    if (bytes[i] !== CIR3_MAGIC[i]) return false;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(4, true) === bytes.byteLength && view.getBigUint64(8, true) === pc;
}

function compileJit(compile, memory, pc, bytes, limit, pages,
                    countPtr, output, capacity, alreadyCompiled) {
  const compiled = alreadyCompiled ?? compile('jit', pc, bytes, limit, pages, {
    tailChaining:false,
    multiblock:false,
    hoistFastMem:false,
    inlineTlb:false,
    mem32Table32:true,
    coldTrial:false,
  });
  if (compiled.needPage !== undefined) return -1;
  if (!compiled.block) return 0;
  return copyOutput(memory, output, capacity, compiled.block, countPtr,
    compiled.telemetry?.decoded ?? 0);
}

export function createCirTrialCompileBridge({compiler, memory, kernelExports,
    trialEnabled = false, linkedFallback, probe = false, readOnly = false, memo, declineMemo, timingEnabled =
      (typeof process !== 'undefined' && process.env?.CIR_BRIDGE_TIMING === '1')}) {
  if (!compiler || typeof compiler.compile !== 'function' ||
      typeof memory !== 'function' || typeof kernelExports !== 'function') {
    throw new TypeError('compiler, memory(), and kernelExports() are required');
  }

  const metrics = {
    variant: trialEnabled ? 'cold' : 'single',
    timingEnabled: Boolean(timingEnabled),
    attempts: 0,
    hits: 0,
    fallbacks: 0,
    fallbackReasons: Object.create(null),
    declineKinds: Object.create(null),
    failureReasons: Object.create(null),
    compileCalls: 0,
    compileThrows: 0,
    emittedBytes: 0,
    emittedBytesByKind: {jit:0, cir:0},
    stagedBytes: 0,
    compileTimeMs: 0,
    compileTimeMinMs: null,
    compileTimeMaxMs: null,
    compileTimeSamplesMs: [],
    compileTimeSamplesDropped: 0,
  };

  function compile(kind, ...args) {
    metrics.compileCalls++;
    const started = metrics.timingEnabled ? nowMs() : 0;
    try {
      const result = compiler.compile(...args);
      const cirBytes = result?.coldIR instanceof Uint8Array ? result.coldIR.byteLength : 0;
      const jitBytes = result?.block instanceof Uint8Array ? result.block.byteLength : 0;
      if (cirBytes) {
        metrics.emittedBytes += cirBytes;
        metrics.emittedBytesByKind.cir += cirBytes;
      }
      if (jitBytes) {
        metrics.emittedBytes += jitBytes;
        metrics.emittedBytesByKind.jit += jitBytes;
      }
      return result;
    } catch (error) {
      metrics.compileThrows++;
      addCount(metrics.failureReasons, kind + '_compile_throw');
      throw error;
    } finally {
      if (metrics.timingEnabled) {
        const elapsed = nowMs() - started;
        if (Number.isFinite(elapsed) && elapsed >= 0) {
          metrics.compileTimeMs += elapsed;
          metrics.compileTimeMinMs = metrics.compileTimeMinMs === null
            ? elapsed : Math.min(metrics.compileTimeMinMs, elapsed);
          metrics.compileTimeMaxMs = metrics.compileTimeMaxMs === null
            ? elapsed : Math.max(metrics.compileTimeMaxMs, elapsed);
          if (metrics.compileTimeSamplesMs.length < TIMING_SAMPLE_LIMIT) {
            metrics.compileTimeSamplesMs.push(Number(elapsed.toFixed(3)));
          } else {
            metrics.compileTimeSamplesDropped++;
          }
        }
      }
    }
  }

  function snapshot() {
    return {
      variant: metrics.variant,
      timingEnabled: metrics.timingEnabled,
      attempts: metrics.attempts,
      hits: metrics.hits,
      fallbacks: metrics.fallbacks,
      fallbackReasons: Object.fromEntries(Object.entries(metrics.fallbackReasons).sort()),
      declineKinds: Object.fromEntries(Object.entries(metrics.declineKinds).sort()),
      failureReasons: Object.fromEntries(Object.entries(metrics.failureReasons).sort()),
      compileCalls: metrics.compileCalls,
      compileThrows: metrics.compileThrows,
      emittedBytes: metrics.emittedBytes,
      emittedBytesByKind: {...metrics.emittedBytesByKind},
      stagedBytes: metrics.stagedBytes,
      compileTiming: {
        enabled: metrics.timingEnabled,
        calls: metrics.timingEnabled ? metrics.compileCalls : 0,
        elapsedMs: metrics.timingEnabled ? Number(metrics.compileTimeMs.toFixed(3)) : null,
        minMs: metrics.compileTimeMinMs === null ? null : Number(metrics.compileTimeMinMs.toFixed(3)),
        maxMs: metrics.compileTimeMaxMs === null ? null : Number(metrics.compileTimeMaxMs.toFixed(3)),
        samplesMs: metrics.timingEnabled ? metrics.compileTimeSamplesMs.slice() : [],
        samplesDropped: metrics.compileTimeSamplesDropped,
      },
    };
  }

  return {
    compileSnapshot(pcArg, ptr, length, countPtr, output, capacity, maxInstructions) {
      const linearMemory = memory();
      const linearBuffer = linearMemory?.buffer;
      const validBuffer = linearBuffer instanceof ArrayBuffer ||
        (typeof SharedArrayBuffer !== 'undefined' && linearBuffer instanceof SharedArrayBuffer);
      if (!linearMemory || !validBuffer) {
        addCount(metrics.failureReasons, 'invalid_memory');
        return 0;
      }

      const pc = asU64(pcArg);
      const bytes = inputBytes(linearMemory, ptr, length);
      const remaining = 4096 - Number(pc & 4095n);
      const requestedLimit = u32(maxInstructions);
      const limit = Math.min(32, requestedLimit);
      const pages = linearMemory.buffer.byteLength / 65536;
      // Never install a provisional, unlinked block in the linked cache.
      // Replay the original request through the SDK, including two-page
      // negotiation and its original budget, when a draft is unavailable.
      const fallback = (reason, provisional) => {
        if (trialEnabled) {
          metrics.fallbacks++;
          addCount(metrics.fallbackReasons, reason ?? 'fallback');
        }
        return linkedFallback
          ? linkedFallback(pcArg, ptr, length, countPtr, output, capacity, maxInstructions)
          : compileJit(compile, linearMemory, pc, bytes, limit, pages,
              countPtr, output, capacity, provisional);
      };

      // The caller is the x86-64 Track B path. Exclude invalid PCs, page
      // crossing windows, and the kernel's explicitly forced one-instruction
      // retries from cold CIR attempts.
      let canAttempt = trialEnabled;
      let rejectReason;
      if (canAttempt && (pc < 0n || pc >= (1n << 47n))) rejectReason = 'pc_range';
      else if (canAttempt && bytes.byteLength === 0) rejectReason = 'empty_input';
      else if (canAttempt && bytes.byteLength > remaining) rejectReason = 'page_crossing';
      else if (canAttempt && (requestedLimit <= 1 || limit <= 1)) rejectReason = 'single_instruction';
      if (rejectReason) canAttempt = false;
      const exps = kernelExports();
      if (canAttempt) {
        if (typeof exps?.kwfex_abi10_cir_can_attempt !== 'function') {
          canAttempt = false;
          rejectReason = 'gate_missing';
        } else {
          try {
            if (Number(exps.kwfex_abi10_cir_can_attempt(pc)) === 0) {
              canAttempt = false;
              rejectReason = 'gate_rejected';
            }
          } catch (error) {
            addCount(metrics.failureReasons, 'gate_throw');
            throw error;
          }
        }
      }
      if (!canAttempt) {
        return fallback(rejectReason);
      }

      metrics.attempts++;
      const cached = memo?.lookup(pc, bytes, limit, pages);
      // A remembered decline is only a JIT policy hint. The linked compiler
      // still receives the live page and performs its normal validation.
      if (!cached && probe && linkedFallback && declineMemo?.lookup(pc, bytes, limit, pages))
        return fallback('remembered_decline');
      const compiled = cached ? {coldIR:cached.cir} : compile('cold', pc, bytes, limit, pages, {
        tailChaining:false,
        multiblock:false,
        hoistFastMem:false,
        inlineTlb:false,
        mem32Table32:true,
        collectMarkers:true,
        coldTrial:true,
        coldProbe:probe,
        coldReadOnly:readOnly,
      });
      if (compiled.coldDeclined) {
        if (!probe || !linkedFallback) throw Error('unexpected cold probe decline');
        const {rejectReason, rejectOpName} = compiled;
        if (!/^[A-Za-z0-9_]{1,47}$/.test(rejectReason ?? '') ||
            typeof rejectOpName !== 'string' || !/^[A-Za-z0-9_]{0,47}$/.test(rejectOpName)) {
          throw Error('invalid trial exporter identifier');
        }
        addCount(metrics.declineKinds, rejectReason + (rejectOpName ? '/' + rejectOpName : ''));
        declineMemo?.remember(pc, bytes, limit, pages);
        return fallback('declined');
      }
      if (compiled.needPage !== undefined) {
        addCount(metrics.failureReasons, 'need_page');
        return linkedFallback ? fallback('need_page') : -1;
      }
      if (!compiled.coldIR) {
        addCount(metrics.failureReasons, 'no_cold_ir');
        return fallback('no_cold_ir', compiled);
      }

      const consumedBytes = cached?.consumedBytes ?? Number(compiler.getLastDecodedBytes?.() ?? 0);
      const cir = compiled.coldIR;
      const decoded = cached?.decoded ?? Number(compiled.telemetry?.decoded ?? 0);
      const cirCapacity = u32(capacity);
      let invalidReason;
      if (!isValidCir3(cir, pc)) invalidReason = 'invalid_cir3';
      else if (!Number.isSafeInteger(consumedBytes) || consumedBytes <= 0 ||
          consumedBytes > bytes.byteLength || consumedBytes > remaining) invalidReason = 'invalid_source_length';
      else if (decoded <= 0 || decoded > limit) invalidReason = 'invalid_decoded_count';
      else if (cir.byteLength > cirCapacity) invalidReason = 'cir_too_large';
      else if (typeof exps?.kwfex_abi10_cir_stage_draft !== 'function') invalidReason = 'stage_missing';
      if (invalidReason) {
        addCount(metrics.failureReasons, invalidReason);
        return fallback(invalidReason);
      }

      // The output buffer is a short-lived staging area in the kernel's own
      // memory. StageDraft copies it synchronously before this callback returns.
      new Uint8Array(linearMemory.buffer, u32(output), cir.byteLength).set(cir);
      let staged;
      try {
        staged = Number(exps.kwfex_abi10_cir_stage_draft(
          pc, consumedBytes, BigInt(u32(output)), cir.byteLength));
      } catch (error) {
        addCount(metrics.failureReasons, 'stage_throw');
        throw error;
      }
      if (staged === 1) {
        if (memo && !cached) memo.remember(pc, bytes, limit, pages, {cir, consumedBytes, decoded});
        metrics.hits++;
        metrics.stagedBytes += cir.byteLength;
        return -5;
      }

      // A rejected stage is not a cache hit and never returns the draft sentinel.
      addCount(metrics.failureReasons, 'stage_rejected');
      return fallback('stage_rejected');
    },
    snapshot,
  };
}

export const CIR_EXEC_STAT_NAMES = Object.freeze([
  'recordsRegistered', 'realFexCirExports', 'fixtureCirExports', 'blocksExecuted',
  'insnsExecuted', 'promoteRequests', 'promotedEntries', 'fallbackJit',
  'invalidatedBeforeExec', 'rollbackFailed', 'evictions', 'authRejects',
  'draftStaged', 'draftPublished', 'draftDiscardedFlush', 'draftRejectedAuth',
  'draftRejectedPromote', 'registerWhileBusyViolations', 'traceCount', 'hashUsed',
]);

export function readCirExecStats(kernelExports, linearMemory) {
  const fn = kernelExports?.kwfex_abi10_cir_exec_stats;
  if (typeof fn !== 'function' || !linearMemory) return null;
  const ptr = u32(fn());
  if (!ptr || ptr + CIR_EXEC_STAT_NAMES.length * 8 > linearMemory.buffer.byteLength) return null;
  const raw = new BigUint64Array(linearMemory.buffer, ptr, CIR_EXEC_STAT_NAMES.length);
  return Object.fromEntries(CIR_EXEC_STAT_NAMES.map((name, i) => [name, Number(raw[i])]));
}
