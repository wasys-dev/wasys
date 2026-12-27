// SPDX-License-Identifier: MIT
const CIR3_MIN_BYTES = 40;
const CIR3_MAGIC = [0x43, 0x49, 0x52, 0x33];

function u32(value) {
  return typeof value === 'bigint' ? Number(value) : (Number(value) >>> 0);
}

function asU64(value) {
  return typeof value === 'bigint' ? value : BigInt(value);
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

function compileJit(compiler, memory, pc, bytes, limit, pages,
                    countPtr, output, capacity, alreadyCompiled) {
  const compiled = alreadyCompiled ?? compiler.compile(pc, bytes, limit, pages, {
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
    trialEnabled = false, linkedFallback}) {
  if (!compiler || typeof compiler.compile !== 'function' ||
      typeof memory !== 'function' || typeof kernelExports !== 'function') {
    throw new TypeError('compiler, memory(), and kernelExports() are required');
  }

  return {
    compileSnapshot(pcArg, ptr, length, countPtr, output, capacity, maxInstructions) {
      const linearMemory = memory();
      const linearBuffer = linearMemory?.buffer;
      const validBuffer = linearBuffer instanceof ArrayBuffer ||
        (typeof SharedArrayBuffer !== 'undefined' && linearBuffer instanceof SharedArrayBuffer);
      if (!linearMemory || !validBuffer) return 0;

      const pc = asU64(pcArg);
      const bytes = inputBytes(linearMemory, ptr, length);
      const remaining = 4096 - Number(pc & 4095n);
      const requestedLimit = u32(maxInstructions);
      const limit = Math.min(32, requestedLimit);
      const pages = linearMemory.buffer.byteLength / 65536;
      // Never install a provisional, unlinked block in the linked cache.
      // Replay the original request through the SDK, including two-page
      // negotiation and its original budget, when a draft is unavailable.
      const fallback = provisional => linkedFallback
        ? linkedFallback(pcArg, ptr, length, countPtr, output, capacity, maxInstructions)
        : compileJit(compiler, linearMemory, pc, bytes, limit, pages,
            countPtr, output, capacity, provisional);

      // The caller is the x86-64 Track B path. Exclude invalid PCs, page
      // crossing windows, and the kernel's explicitly forced one-instruction
      // retries from cold CIR attempts.
      let canAttempt = trialEnabled && pc < (1n << 47n) && bytes.byteLength > 0 &&
        bytes.byteLength <= remaining && requestedLimit > 1 && limit > 1;
      const exps = kernelExports();
      if (canAttempt) {
        canAttempt = typeof exps?.kwfex_abi10_cir_can_attempt === 'function' &&
          Number(exps.kwfex_abi10_cir_can_attempt(pc)) !== 0;
      }
      if (!canAttempt) {
        return fallback();
      }

      const compiled = compiler.compile(pc, bytes, limit, pages, {
        tailChaining:false,
        multiblock:false,
        hoistFastMem:false,
        inlineTlb:false,
        mem32Table32:true,
        collectMarkers:true,
        coldTrial:true,
      });
      if (compiled.needPage !== undefined) return linkedFallback ? fallback() : -1;
      if (!compiled.coldIR) {
        return fallback(compiled);
      }

      const consumedBytes = Number(compiler.getLastDecodedBytes?.() ?? 0);
      const cir = compiled.coldIR;
      const decoded = Number(compiled.telemetry?.decoded ?? 0);
      const cirCapacity = u32(capacity);
      if (!isValidCir3(cir, pc) || !Number.isSafeInteger(consumedBytes) ||
          consumedBytes <= 0 || consumedBytes > bytes.byteLength ||
          consumedBytes > remaining || decoded <= 0 || decoded > limit ||
          cir.byteLength > cirCapacity ||
          typeof exps?.kwfex_abi10_cir_stage_draft !== 'function') {
        return fallback();
      }

      // The output buffer is a short-lived staging area in the kernel's own
      // memory. StageDraft copies it synchronously before this callback returns.
      new Uint8Array(linearMemory.buffer, u32(output), cir.byteLength).set(cir);
      const staged = Number(exps.kwfex_abi10_cir_stage_draft(
        pc, consumedBytes, BigInt(u32(output)), cir.byteLength));
      if (staged === 1) return -5;

      // A rejected stage is not a cache hit and never returns the draft sentinel.
      return fallback();
    },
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
