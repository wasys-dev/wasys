// SPDX-License-Identifier: MIT
import {createLinkedMemo} from './baseline-memo.mjs';
import {createLinkedMemo as createCandidate} from './candidate-memo.mjs';
import {sameBytes} from './same-bytes.mjs';

const BRANCH_PAGE = 0x01000000;
const MAX_INPUT = 4096;

// Flat counters can be copied into a profile point and subtracted later.
// Two-page status 5 is a two-page callback. A declined two-page request
// compiles page one, so it is counted as single (or hint for status 5).
export function newShadowCounts() {
  return {
    requests:0, baseline:0, candidate:0, saved:0, lost:0, savedModules:0, lostModules:0,
    baselineSingle:0, candidateSingle:0, savedSingle:0, lostSingle:0,
    baselineHint:0, candidateHint:0, savedHint:0, lostHint:0,
    baselineTwoPage:0, candidateTwoPage:0, savedTwoPage:0, lostTwoPage:0,
  };
}

function callbackKind(two, args, status) {
  const flags = two && (typeof args[10] === 'number' || typeof args[10] === 'bigint')
    ? Number(args[10]) : 0;
  if (two && (flags & BRANCH_PAGE)) return 'TwoPage';
  return Number(status) === 5 ? 'Hint' : 'Single';
}

function index(value) {
  if (typeof value === 'bigint') return Number(value);
  if (typeof value !== 'number') return NaN;
  // The raw memory32 ABI can receive signed i32 pointers.
  return value < 0 && value >= -0x80000000 && Number.isInteger(value) ? value >>> 0 : value;
}

function fits(buffer, ptr, length) {
  return Number.isSafeInteger(ptr) && Number.isSafeInteger(length) &&
    ptr >= 0 && length >= 0 && ptr <= buffer.byteLength - length;
}

function copySpan(from, to, ptrArg, lengthArg) {
  const ptr = index(ptrArg), length = index(lengthArg);
  if (length && fits(from, ptr, length) && fits(to, ptr, length)) {
    new Uint8Array(to, ptr, length).set(new Uint8Array(from, ptr, length));
  }
}

function sameSpan(a, b, ptrArg, lengthArg) {
  const ptr = index(ptrArg), length = index(lengthArg);
  const validA = fits(a, ptr, length), validB = fits(b, ptr, length);
  if (!validA || !validB) return validA === validB;
  return sameBytes(new Uint8Array(a, ptr, length), new Uint8Array(b, ptr, length));
}

function stageSpan(from, to, ptr, length) {
  const n = index(length);
  // The memo only reads spans of at most a guest page. Invalid requests
  // bypass it and are replayed without copying an unbounded range.
  if (n > 0 && n <= MAX_INPUT) copySpan(from, to, ptr, length);
}

function record(counts, liveKind, candidateKind, status) {
  ++counts.requests;
  if (liveKind) {
    ++counts.baseline;
    ++counts['baseline' + liveKind];
  }
  if (candidateKind) {
    ++counts.candidate;
    ++counts['candidate' + candidateKind];
  }
  if (liveKind && liveKind !== candidateKind) {
    ++counts.saved;
    ++counts['saved' + liveKind];
    if (Number(status) >= 8) ++counts.savedModules;
  }
  if (candidateKind && candidateKind !== liveKind) {
    ++counts.lost;
    ++counts['lost' + candidateKind];
    if (Number(status) >= 8) ++counts.lostModules;
  }
}

// Diagnostic only: the baseline owns all real compiler calls and all writes
// to guest memory. The candidate receives the same pre-call spans and replays
// the baseline result only if its own cache would have called the compiler.
export function withShadow(raw, memory, options, counts = newShadowCounts()) {
  let frame = null;
  let consumed = 0, requested = 0n;
  const scratch = {buffer:new ArrayBuffer(0)};
  const liveRaw = {...raw};
  const candidateRaw = {
    take_consumed_bytes:() => frame.consumed,
    get_requested_branch_page:() => frame.requested,
  };

  function liveCallback(name, two) {
    return (...args) => {
      const result = Reflect.apply(raw[name], raw, args);
      if (frame.liveKind) throw Error('multiple baseline callbacks in one request');
      frame.liveKind = callbackKind(two, args, result);
      return result;
    };
  }

  function replayCallback(two) {
    return (...args) => {
      if (frame.candidateKind) throw Error('multiple candidate callbacks in one request');
      frame.candidateKind = callbackKind(two, args, frame.status);
      // A compiler can grow memory. Reproduce the size change at the
      // callback boundary so the candidate does not admit a stale context.
      if (scratch.buffer.byteLength !== frame.buffer.byteLength) {
        scratch.buffer = new ArrayBuffer(frame.buffer.byteLength);
      }
      if (Number(frame.status) >= 8) {
        copySpan(frame.buffer, scratch.buffer, args[two ? 7 : 4], frame.status);
        copySpan(frame.buffer, scratch.buffer, args[two ? 6 : 3], 4);
      }
      return frame.status;
    };
  }

  for (const [name, two] of [['compile_snapshot', false], ['compile_snapshot_2page', true]]) {
    if (typeof raw[name] === 'function') {
      liveRaw[name] = liveCallback(name, two);
      candidateRaw[name] = replayCallback(two);
    }
  }
  for (const name of ['take_consumed_bytes', 'get_requested_branch_page']) {
    if (typeof raw[name] === 'function') {
      liveRaw[name] = (...args) => Reflect.apply(raw[name], raw, args);
    }
  }

  const live = createLinkedMemo(liveRaw, memory, options);
  const shadow = createCandidate(candidateRaw, () => scratch, options);
  const imports = {...live.imports};

  for (const [name, two] of [['compile_snapshot', false], ['compile_snapshot_2page', true]]) {
    if (typeof live.imports[name] !== 'function') continue;
    imports[name] = (...args) => {
      const previous = frame;
      const current = {
        liveKind:null, candidateKind:null, status:undefined, buffer:null, consumed:0, requested:0n,
      };
      frame = current;
      consumed = 0;
      requested = 0n;
      try {
        const before = memory().buffer;
        if (scratch.buffer.byteLength !== before.byteLength) {
          scratch.buffer = new ArrayBuffer(before.byteLength);
        }
        // Stage before the real call: output, count and either input may
        // overlap. Copying both spans from the same buffer preserves aliases.
        stageSpan(before, scratch.buffer, args[1], args[2]);
        if (two && (typeof args[10] === 'number' || typeof args[10] === 'bigint') &&
            (Number(args[10]) & BRANCH_PAGE)) {
          stageSpan(before, scratch.buffer, args[4], args[5]);
        }
        current.status = live.imports[name](...args);
        current.buffer = memory().buffer;
        current.consumed = typeof live.imports.take_consumed_bytes === 'function'
          ? live.imports.take_consumed_bytes() : 0;
        current.requested = typeof live.imports.get_requested_branch_page === 'function'
          ? live.imports.get_requested_branch_page() : 0n;

        const answer = shadow.imports[name](...args);
        const shadowConsumed = shadow.imports.take_consumed_bytes();
        const shadowRequested = shadow.imports.get_requested_branch_page();
        const status = Number(current.status);
        const countPtr = args[two ? 6 : 3], outputPtr = args[two ? 7 : 4];
        if (Number(answer) !== status || shadowConsumed !== current.consumed ||
            shadowRequested !== current.requested ||
            (status >= 8 && (!sameSpan(current.buffer, scratch.buffer, countPtr, 4) ||
              !sameSpan(current.buffer, scratch.buffer, outputPtr, status)))) {
          throw Error('shadow response mismatch at request ' + (counts.requests + 1) + ' (' + name + ')');
        }
        record(counts, current.liveKind, current.candidateKind, current.status);
        consumed = current.consumed;
        requested = current.requested;
        // If the candidate hit while the real compiler grew memory, it did
        // not cross the replay boundary. Resize after comparing that hit.
        if (scratch.buffer.byteLength !== current.buffer.byteLength) {
          scratch.buffer = new ArrayBuffer(current.buffer.byteLength);
        }
        return current.status;
      } finally {
        frame = previous;
      }
    };
  }

  if (typeof live.imports.take_consumed_bytes === 'function') {
    imports.take_consumed_bytes = () => {
      const n = consumed;
      consumed = 0;
      return n;
    };
  }
  if (typeof live.imports.get_requested_branch_page === 'function') {
    imports.get_requested_branch_page = () => {
      const p = requested;
      requested = 0n;
      return p;
    };
  }
  for (const [name, cache] of [['a', live], ['b', shadow]]) {
    for (const key of ['bytes','entries','overlapSavedBytes','capacityEvictions'])
      Object.defineProperty(counts, name + '_' + key, {enumerable:true, get:() => cache.snapshot[key] ?? 0});
  }
  return {imports, snapshot:live.snapshot};
}
