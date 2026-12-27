// SPDX-License-Identifier: MIT
import {Buffer} from 'node:buffer';

const MAX_ENTRIES = 4096;
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
const MAX_SINGLE_PAGE_INPUT = 4096;
const TWO_PAGE_BRANCH_FLAG = 0x01000000;
const TWO_PAGE_BYTES = 4096;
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

function unsignedFlags(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > 0xffffffffn) return null;
    return Number(value);
  }
  if (!Number.isSafeInteger(value) || value < -0x80000000 || value > 0xffffffff) return null;
  return value >>> 0;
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

// A single-page entry is keyed by PC; a two-page entry by PC and staged-page
// base. Hits compare current guest bytes; owned input copies are made before
// compilation can overwrite an aliased source region.
export function createLinkedMemo(imports, getMemory, {twoPage = false} = {}) {
  if (!imports || typeof imports.compile_snapshot !== 'function') {
    throw new TypeError('createLinkedMemo requires compile_snapshot');
  }
  if (typeof getMemory !== 'function') throw new TypeError('createLinkedMemo requires getMemory');
  if (typeof twoPage !== 'boolean') throw new TypeError('twoPage must be a boolean');

  const compileSinglePage = imports.compile_snapshot;
  const compileTwoPageOriginal = imports.compile_snapshot_2page;
  if (twoPage && typeof compileTwoPageOriginal !== 'function') {
    throw new TypeError('twoPage memoization requires compile_snapshot_2page');
  }
  const takeConsumedBytes = imports.take_consumed_bytes;
  const getRequestedBranchPage = imports.get_requested_branch_page;
  const entries = new Map();
  let lruHead = null;
  let lruTail = null;
  let payloadBytes = 0;
  let hits = 0;
  let misses = 0;
  let bypasses = 0;
  let twoPageHits = 0;
  let twoPageMisses = 0;
  let twoPageBypasses = 0;
  let twoPageEntryCount = 0;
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

  function requestTwoPageContext(args) {
    const [pcArg, inputPtrArg, inputLengthArg, pageBaseArg, pagePtrArg, pageLengthArg,
      countPtrArg, outputPtrArg, capacityArg, limitArg, flagsArg] = args;
    const flags = unsignedFlags(flagsArg);
    if (flags === null || (flags & TWO_PAGE_BRANCH_FLAG) === 0) return null;

    const context = requestContext([
      pcArg, inputPtrArg, inputLengthArg, countPtrArg, outputPtrArg, capacityArg, limitArg,
    ]);
    const pageBase = guestPc(pageBaseArg);
    const pagePtr = unsignedInteger(pagePtrArg);
    const pageLength = unsignedInteger(pageLengthArg);
    if (!context || pageBase === null || pageBase === 0n || (pageBase & 4095n) !== 0n ||
        pagePtr === null || pageLength !== TWO_PAGE_BYTES) return null;

    let page;
    try {
      page = new Uint8Array(context.buffer, pagePtr, pageLength);
    } catch {
      return null;
    }
    return {...context, pageBase, pagePtr, pageLength, flags, page};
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

  function removeEntry(key) {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    if (entry.prev) entry.prev.next = entry.next;
    else lruHead = entry.next;
    if (entry.next) entry.next.prev = entry.prev;
    else lruTail = entry.prev;
    entry.prev = null;
    entry.next = null;
    payloadBytes -= entry.payloadBytes;
    if (entry.kind === 'two-page') --twoPageEntryCount;
  }

  function evictOldest() {
    if (!lruHead) return false;
    removeEntry(lruHead.key);
    return true;
  }

  function tryHit(key, context, twoPageContext = null) {
    const activeBuffer = context.memory.buffer;
    if (!activeBuffer || activeBuffer.byteLength !== context.pages * MEMORY_PAGE_SIZE) return false;
    const entry = entries.get(key);
    if (!entry || entry.kind !== (twoPageContext ? 'two-page' : 'single') ||
        entry.limit !== context.limit || entry.pages !== context.pages ||
        entry.input.byteLength !== context.inputLength || !equalViewToCopy(context.input, entry.input) ||
        entry.wasm.byteLength > context.capacity) return false;
    if (twoPageContext && (entry.pageBase !== twoPageContext.pageBase ||
        entry.pageLength !== twoPageContext.pageLength || entry.flags !== twoPageContext.flags ||
        entry.page.byteLength !== twoPageContext.pageLength ||
        !equalViewToCopy(twoPageContext.page, entry.page))) return false;

    let output;
    let countView;
    try {
      output = new Uint8Array(activeBuffer, context.outputPtr, entry.wasm.byteLength);
      countView = new DataView(activeBuffer);
      if (context.countPtr > activeBuffer.byteLength - 4) return false;
    } catch {
      return false;
    }
    output.set(entry.wasm);
    countView.setUint32(context.countPtr, entry.decoded, true);
    pendingConsumedBytes = entry.consumed;
    pendingBranchPage = 0n;
    touch(entry);
    ++hits;
    if (twoPageContext) ++twoPageHits;
    return entry.wasm.byteLength;
  }

  function insertEntry(key, kind, context, inputCopy, wasmBytes, decoded, consumed, twoPageContext = null, pageCopy = null) {
    const payload = inputCopy.byteLength + wasmBytes.byteLength + (pageCopy?.byteLength ?? 0);
    if (payload > MAX_PAYLOAD_BYTES) return;

    removeEntry(key);
    while (entries.size >= MAX_ENTRIES || payloadBytes + payload > MAX_PAYLOAD_BYTES) {
      if (!evictOldest()) return;
    }
    const entry = {
      key,
      kind,
      input: inputCopy,
      wasm: wasmBytes,
      decoded,
      consumed,
      limit: context.limit,
      pages: context.pages,
      ...(twoPageContext ? {
        pageBase: twoPageContext.pageBase,
        pageLength: twoPageContext.pageLength,
        flags: twoPageContext.flags,
        page: pageCopy,
      } : {}),
      payloadBytes: payload,
      prev: lruTail,
      next: null,
    };
    entries.set(key, entry);
    if (lruTail) lruTail.next = entry;
    else lruHead = entry;
    lruTail = entry;
    payloadBytes += payload;
    if (kind === 'two-page') ++twoPageEntryCount;
  }

  function compileSnapshot(...args) {
    clearPending();
    const context = requestContext(args);
    let inputCopy;
    if (context) {
      const hit = tryHit(context.pc, context);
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
    insertEntry(context.pc, 'single', context, inputCopy, output, decoded, pendingConsumedBytes);
    return status;
  }

  function compileTwoPage(...args) {
    clearPending();
    if (!twoPage) {
      const status = Reflect.apply(compileTwoPageOriginal, imports, args);
      captureAfterCall(status);
      return status;
    }

    const context = requestTwoPageContext(args);
    if (!context) {
      ++bypasses;
      ++twoPageBypasses;
      const status = Reflect.apply(compileTwoPageOriginal, imports, args);
      captureAfterCall(status);
      return status;
    }

    const key = `two-page:${context.pc.toString(16)}:${context.pageBase.toString(16)}`;
    const hit = tryHit(key, context, context);
    if (hit !== false) return hit;

    // Both views can overlap the output region. Snapshot before the original
    // call stages page 2 or writes the generated module.
    const inputCopy = context.input.slice();
    const pageCopy = context.page.slice();
    ++misses;
    ++twoPageMisses;
    const status = Reflect.apply(compileTwoPageOriginal, imports, args);
    captureAfterCall(status);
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
    if (inputCopy.byteLength + pageCopy.byteLength + output.byteLength > MAX_PAYLOAD_BYTES) return status;
    insertEntry(key, 'two-page', context, inputCopy, output, decoded, pendingConsumedBytes,
      context, pageCopy);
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
    get twoPageEnabled() { return twoPage; },
    get twoPageEntries() { return twoPageEntryCount; },
    get twoPageHits() { return twoPageHits; },
    get twoPageMisses() { return twoPageMisses; },
    get twoPageBypasses() { return twoPageBypasses; },
    clear() {
      entries.clear();
      lruHead = null;
      lruTail = null;
      payloadBytes = 0;
      twoPageEntryCount = 0;
    },
  });
  return {imports: wrappedImports, snapshot};
}
