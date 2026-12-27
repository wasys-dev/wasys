// SPDX-License-Identifier: MIT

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
  let pc;
  try {
    if (typeof value === 'bigint') pc = value;
    else if (Number.isSafeInteger(value)) pc = BigInt(value);
    else return null;
  } catch {
    return null;
  }
  return pc >= 0n && pc < MAX_GUEST_PC ? pc : null;
}

function hashBytes(bytes) {
  let hash = 0x811c9dc5;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return hash.toString(16);
}

function sameBytes(left, right) {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; ++i) {
    if (left[i] !== right[i]) return false;
  }
  return true;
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

// Memoizes only successful single-page compiler outputs. Each wrapper owns its
// own bounded LRU; no memory, page, module instance, authorization, or link
// state is retained.
export function createLinkedMemo(imports, getMemory) {
  if (!imports || typeof imports.compile_snapshot !== 'function') {
    throw new TypeError('createLinkedMemo requires compile_snapshot');
  }
  if (typeof getMemory !== 'function') throw new TypeError('createLinkedMemo requires getMemory');

  const compileSinglePage = imports.compile_snapshot;
  const compileTwoPageOriginal = imports.compile_snapshot_2page;
  const takeConsumedBytes = imports.take_consumed_bytes;
  const getRequestedBranchPage = imports.get_requested_branch_page;
  const buckets = new Map();
  const lru = new Set();
  let entryCount = 0;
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
    // The import's positive result is a Wasm module byte length. Status 5 is
    // the branch-page request code; negative statuses include NeedPage and CIR
    // draft. None of those carries a reusable module or consumed length.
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
        inputLength === 0 || inputLength > MAX_SINGLE_PAGE_INPUT) return null;
    if (inputLength > PAGE_SIZE - Number(pc & 4095n)) return null;

    const memory = getMemory();
    if (!memory || !memory.buffer) return null;
    const buffer = memory.buffer;
    const memoryBytes = buffer.byteLength;
    if (memoryBytes <= 0 || memoryBytes % MEMORY_PAGE_SIZE !== 0) return null;
    let input;
    try {
      input = new Uint8Array(buffer, inputPtr, inputLength).slice();
    } catch {
      return null;
    }
    return {
      buffer,
      pc,
      inputPtr,
      inputLength,
      input,
      countPtr,
      outputPtr,
      capacity,
      limit,
      pages: memoryBytes / MEMORY_PAGE_SIZE,
    };
  }

  function bucketKey(context) {
    return `${context.pc.toString(16)}:${context.limit}:${context.pages}:` +
      `${context.inputLength}:${hashBytes(context.input)}`;
  }

  function findEntry(context) {
    const key = bucketKey(context);
    const bucket = buckets.get(key);
    if (!bucket) return null;
    for (const entry of bucket) {
      if (sameBytes(entry.input, context.input)) {
        lru.delete(entry);
        lru.add(entry);
        return entry;
      }
    }
    return null;
  }

  function removeEntry(entry) {
    const bucket = buckets.get(entry.bucketKey);
    const index = bucket?.indexOf(entry) ?? -1;
    if (index >= 0) {
      bucket.splice(index, 1);
      if (bucket.length === 0) buckets.delete(entry.bucketKey);
    }
    lru.delete(entry);
    --entryCount;
    payloadBytes -= entry.payloadBytes;
  }

  function insertEntry(context, wasmBytes, decoded, consumed) {
    const inputCopy = context.input.slice();
    const wasmCopy = wasmBytes.slice();
    const bytes = inputCopy.byteLength + wasmCopy.byteLength;
    if (bytes > MAX_PAYLOAD_BYTES) return;
    while (entryCount >= MAX_ENTRIES || payloadBytes + bytes > MAX_PAYLOAD_BYTES) {
      const oldest = lru.values().next().value;
      if (!oldest) return;
      removeEntry(oldest);
    }
    const key = bucketKey(context);
    const entry = {
      bucketKey: key,
      input: inputCopy,
      wasm: wasmCopy,
      decoded,
      consumed,
      payloadBytes: bytes,
    };
    let bucket = buckets.get(key);
    if (!bucket) buckets.set(key, bucket = []);
    bucket.push(entry);
    lru.add(entry);
    ++entryCount;
    payloadBytes += bytes;
  }

  function tryHit(context) {
    const entry = findEntry(context);
    if (!entry || entry.wasm.byteLength > context.capacity) return false;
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
    ++hits;
    return entry.wasm.byteLength;
  }

  function compileSnapshot(...args) {
    clearPending();
    const context = requestContext(args);
    if (context) {
      const hit = tryHit(context);
      if (hit !== false) return hit;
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
      const data = new DataView(context.buffer);
      if (context.countPtr > context.buffer.byteLength - 4) return status;
      decoded = data.getUint32(context.countPtr, true);
      if (decoded <= 1 || decoded > context.limit || pendingConsumedBytes <= 0 ||
          pendingConsumedBytes > context.inputLength) return status;
      output = new Uint8Array(context.buffer, context.outputPtr, length).slice();
    } catch {
      return status;
    }
    if (context.inputLength + output.byteLength > MAX_PAYLOAD_BYTES) return status;
    insertEntry(context, output, decoded, pendingConsumedBytes);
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
    get entries() { return entryCount; },
    get bytes() { return payloadBytes; },
    get hits() { return hits; },
    get misses() { return misses; },
    get bypasses() { return bypasses; },
    clear() {
      buckets.clear();
      lru.clear();
      entryCount = 0;
      payloadBytes = 0;
    },
  });
  return {imports: wrappedImports, snapshot};
}
