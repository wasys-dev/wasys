// SPDX-License-Identifier: MIT
// A bounded hint for speculative cross-page branch tracing. A collision can
// forget a PC, but only an exact PC match can enable tracing. No code bytes,
// memory views or host pointers are retained.
const SLOTS = 1024;
const MIN_PC = -(1n << 63n);
const MAX_PC = (1n << 64n) - 1n;

function slotFor(pc) {
  const low = Number(pc & 0xffffffffn);
  const high = Number((pc >> 32n) & 0xffffffffn);
  let hash = Math.imul(low ^ (low >>> 16) ^ Math.imul(high, 0x9e3779b1), 0x45d9f3b);
  hash ^= hash >>> 16;
  return hash & (SLOTS - 1);
}

export function createDemandBranchPolicy() {
  const slots = new Array(SLOTS).fill(null);
  let first = 0, repeated = 0, replaced = 0;

  function allow(pc) {
    if (typeof pc !== 'bigint') throw new TypeError('PC must be a bigint');
    // Accept both signed Wasm i64 and unsigned x86-64 representations.
    if (pc < MIN_PC || pc > MAX_PC) throw new RangeError('PC must fit in 64 bits');
    const index = slotFor(pc);
    const previous = slots[index];
    if (previous === pc) {
      ++repeated;
      return true;
    }
    ++first;
    if (previous !== null) ++replaced;
    slots[index] = pc;
    return false;
  }

  // `first` counts every miss, including replacements. A replaced PC must
  // be observed again before tracing is allowed for it.
  function snapshot() {
    return {first, repeated, replaced};
  }

  return {allow, snapshot};
}
