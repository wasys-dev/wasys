// SPDX-License-Identifier: MIT
import {Buffer} from 'node:buffer';

const MAX_ENTRIES = 4096;
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
const MAX_SINGLE_PAGE_INPUT = 4096;
const PAGE_SIZE = 4096;
const MEMORY_PAGE_SIZE = 65536;
const MAX_GUEST_PC = 1n << 47n;

function unsignedInteger(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > 0xffffffffn) return null;
    return Number(value);
  }
  return Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff ? value : null;
}

function guestPc(value) {
  if (typeof value === 'bigint') return value >= 0n && value < MAX_GUEST_PC ? value : null;
  if (!Number.isSafeInteger(value) || value < 0) return null;
  const pc = BigInt(value);
  return pc < MAX_GUEST_PC ? pc : null;
}

function returnedLength(status) {
  if (typeof status === 'bigint') {
    if (status < 0n || status > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(status);
  }
  return Number.isSafeInteger(status) ? status : null;
}

function consumedLength(value) {
  const number = returnedLength(value);
  return number !== null && number >= 0 && number <= 0xffffffff ? number : 0;
}

function equalViewToCopy(view, copy) {
  return view.byteLength === copy.byteLength && Buffer.compare(view, copy) === 0;
}

// One last successful artifact per PC. Hits compare against a view of current
// guest memory; input bytes are copied only on a miss, before output can alias
// and overwrite the source.
export function createLinkedMemo(imports, getMemory) {
  if (!imports || typeof imports.compile_snapshot !== 'function') {
    throw new TypeError('createLinkedMemo requires compile_snapshot');
  }
  if (typeof getMemory !== 'function') throw new TypeError('createLinkedMemo requires getMemory');

  const compileSinglePage = imports.compile_snapshot;
  const compileTwoPageOriginal = imports.compile_snapshot_2page;
  const takeConsumedBytes = imports.take_consumed_bytes;
  const getRequestedBranchPage = imports.get_requested_branch_page;
  const entries = new Map();
  let lruHead = null;
  let lruTail = null;
  let payloadBytes = 0;
  let hits = 0;
  let misses = 0;
  let bypasses = 0;
  let pendingConsumedBytes = 0;
  let pendingBranchPage = 0n;

  function clearPending() {
    pendingConsumedBytes = 0;
    pendingBranchPage = 0n;
  }

  function captureAfterCall(status) {
    pendingBranchPage = typeof getRequestedBranchPage === 'function'
      ? Reflect.apply(getRequestedBranchPage, imports, [])
      : 0n;
    const length = returnedLength(status);
    // 5 requests a branch page. Negative/zero statuses and all control results
    // carry no reusable module or consumed-byte telemetry.
    if (length !== null && length >= 8 && length !== 5 && typeof takeConsumedBytes === 'function') {
      pendingConsumedBytes = consumedLength(Reflect.apply(takeConsumedBytes, imports, []));
    }
  }

  function requestContext(args) {
    const [pcArg, inputPtrArg, inputLengthArg, countPtrArg, outputPtrArg, capacityArg, limitArg] = args;
    const pc = guestPc(pcArg);
    const inputPtr = unsignedInteger(inputPtrArg);
    const inputLength = unsignedInteger(inputLengthArg);
    const countPtr = unsignedInteger(countPtrArg);
    const outputPtr = unsignedInteger(outputPtrArg);
    const capacity = unsignedInteger(capacityArg);
    const limit = unsignedInteger(limitArg);
    if (pc === null || inputPtr === null || inputLength === null || countPtr === null ||
        outputPtr === null || capacity === null || limit === null || limit <= 1 ||
        inputLength === 0 || inputLength > MAX_SINGLE_PAGE_INPUT ||
        inputLength > PAGE_SIZE - Number(pc & 4095n)) return null;

    const memory = getMemory();
    if (!memory || !memory.buffer) return null;
    const buffer = memory.buffer;
    const memoryBytes = buffer.byteLength;
    if (memoryBytes <= 0 || memoryBytes % MEMORY_PAGE_SIZE !== 0) return null;
    let input;
    try {
      input = new Uint8Array(buffer, inputPtr, inputLength);
    } catch {
      return null;
    }
    return {
      memory,
      buffer,
      pc,
      input,
      inputLength,
      countPtr,
      outputPtr,
      capacity,
      limit,
      pages: memoryBytes / MEMORY_PAGE_SIZE,
    };
  }

  function touch(entry) {
    if (entry === lruTail) return;
    if (entry.prev) entry.prev.next = entry.next;
    else lruHead = entry.next;
    if (entry.next) entry.next.prev = entry.prev;
    entry.prev = lruTail;
    entry.next = null;
    if (lruTail) lruTail.next = entry;
    else lruHead = entry;
    lruTail = entry;
  }

  function removeEntry(pc) {
    const entry = entries.get(pc);
    if (!entry) return;
    entries.delete(pc);
    if (entry.prev) entry.prev.next = entry.next;
    else lruHead = entry.next;
    if (entry.next) entry.next.prev = entry.prev;
    else lruTail = entry.prev;
    entry.prev = null;
    entry.next = null;
    payloadBytes -= entry.payloadBytes;
  }

  function evictOldest() {
    if (!lruHead) return false;
    removeEntry(lruHead.pc);
    return true;
  }

  function tryHit(context) {
    const entry = entries.get(context.pc);
    if (!entry || entry.limit !== context.limit || entry.pages !== context.pages ||
        entry.input.byteLength !== context.inputLength || !equalViewToCopy(context.input, entry.input) ||
        entry.wasm.byteLength > context.capacity) return false;

    let output;
    let countView;
    try {
      output = new Uint8Array(context.buffer, context.outputPtr, entry.wasm.byteLength);
      countView = new DataView(context.buffer);
      if (context.countPtr > context.buffer.byteLength - 4) return false;
    } catch {
      return false;
    }
    output.set(entry.wasm);
    countView.setUint32(context.countPtr, entry.decoded, true);
    pendingConsumedBytes = entry.consumed;
    pendingBranchPage = 0n;
    touch(entry);
    ++hits;
    return entry.wasm.byteLength;
  }

  function insertEntry(context, inputCopy, wasmBytes, decoded, consumed) {
    const payload = inputCopy.byteLength + wasmBytes.byteLength;
    if (payload > MAX_PAYLOAD_BYTES) return;

    removeEntry(context.pc);
    while (entries.size >= MAX_ENTRIES || payloadBytes + payload > MAX_PAYLOAD_BYTES) {
      if (!evictOldest()) return;
    }
    const entry = {
      pc:context.pc,
      input: inputCopy,
      wasm: wasmBytes,
      decoded,
      consumed,
      limit: context.limit,
      pages: context.pages,
      payloadBytes: payload,
      prev: lruTail,
      next: null,
    };
    entries.set(context.pc, entry);
    if (lruTail) lruTail.next = entry;
    else lruHead = entry;
    lruTail = entry;
    payloadBytes += payload;
  }

  function compileSnapshot(...args) {
    clearPending();
    const context = requestContext(args);
    let inputCopy;
    if (context) {
      const hit = tryHit(context);
      if (hit !== false) return hit;
      // Do this before the original import: its output region may alias input.
      inputCopy = context.input.slice();
      ++misses;
    } else {
      ++bypasses;
    }

    const status = Reflect.apply(compileSinglePage, imports, args);
    captureAfterCall(status);
    if (!context) return status;

    const length = returnedLength(status);
    if (length === null || length < 8 || length === 5 || length > MAX_PAYLOAD_BYTES ||
        length > context.capacity || pendingBranchPage !== 0n) return status;

    let decoded;
    let output;
    try {
      const buffer = context.memory.buffer;
      if (buffer.byteLength !== context.pages * MEMORY_PAGE_SIZE) return status;
      const data = new DataView(buffer);
      if (context.countPtr > buffer.byteLength - 4) return status;
      decoded = data.getUint32(context.countPtr, true);
      if (decoded <= 1 || decoded > context.limit || pendingConsumedBytes <= 0 ||
          pendingConsumedBytes > context.inputLength) return status;
      output = new Uint8Array(buffer, context.outputPtr, length).slice();
    } catch {
      return status;
    }
    if (inputCopy.byteLength + output.byteLength > MAX_PAYLOAD_BYTES) return status;
    insertEntry(context, inputCopy, output, decoded, pendingConsumedBytes);
    return status;
  }

  function compileTwoPage(...args) {
    clearPending();
    const status = Reflect.apply(compileTwoPageOriginal, imports, args);
    captureAfterCall(status);
    return status;
  }

  const wrappedImports = {...imports, compile_snapshot: compileSnapshot};
  if (typeof compileTwoPageOriginal === 'function') wrappedImports.compile_snapshot_2page = compileTwoPage;
  if (typeof takeConsumedBytes === 'function') {
    wrappedImports.take_consumed_bytes = () => {
      const value = pendingConsumedBytes;
      pendingConsumedBytes = 0;
      return value;
    };
  }
  if (typeof getRequestedBranchPage === 'function') {
    wrappedImports.get_requested_branch_page = () => {
      const value = pendingBranchPage;
      pendingBranchPage = 0n;
      return value;
    };
  }

  const snapshot = Object.freeze({
    get entries() { return entries.size; },
    get bytes() { return payloadBytes; },
    get hits() { return hits; },
    get misses() { return misses; },
    get bypasses() { return bypasses; },
    clear() {
      entries.clear();
      lruHead = null;
      lruTail = null;
      payloadBytes = 0;
    },
  });
  return {imports: wrappedImports, snapshot};
}
