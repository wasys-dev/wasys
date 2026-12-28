// SPDX-License-Identifier: MIT
// Narrow x86-64 CIR3 rebase: exactly one guest instruction and one 64-bit
// architectural GPR-to-GPR Copy. All other encodings fail closed.
//
// CIR3 does not retain the provenance of immediates or of a straight-line
// exit. In particular, the exporter also marks a direct jump to the next RIP
// as straight-line. Do not extend this to arbitrary straight-line blocks.
// For this one-instruction subset a nontrivial architectural GPR copy rules
// out x86-64 jumps; calls/returns have memory/other terminators, and LOOP has
// a decrement and a conditional exit. The exporter emits PC-derived values
// as constants/immediates, which this subset rejects.
//
// This is not a source-byte or permission check. The caller must establish
// identical complete guest bytes, the same compiler profile and live kernel
// authorization for the new PC, and retain the normal staging checks.

const HEADER_BYTES = 40;
const RECORD_BYTES = 16;
const CIR3_MAGIC = 0x33524943;
const COPY_OP = 2;
const CANONICAL_END = 1n << 47n;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const getBuffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer').get;
const getOffset = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteOffset').get;
const getLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteLength').get;
const getArrayBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;

function viewOf(input) {
  if (!(input instanceof Uint8Array) || !ArrayBuffer.isView(input)) return null;
  try {
    const buffer = getBuffer.call(input);
    // The ArrayBuffer getter rejects SharedArrayBuffer, including across realms.
    const backingLength = getArrayBufferLength.call(buffer);
    const offset = getOffset.call(input);
    const length = getLength.call(input);
    if (length !== HEADER_BYTES + RECORD_BYTES || offset > backingLength ||
        length > backingLength - offset) return null;
    return new Uint8Array(buffer, offset, length);
  } catch {
    return null;
  }
}

function canonical(pc) {
  return typeof pc === 'bigint' && pc >= 0n && pc < CANONICAL_END;
}

export function rebaseCir(cir, oldPc, newPc) {
  if (!canonical(oldPc) || !canonical(newPc)) return null;
  const input = viewOf(cir);
  if (!input) return null;
  try {
    const v = new DataView(input.buffer, input.byteOffset, input.byteLength);
    if (v.getUint32(0, true) !== CIR3_MAGIC || v.getUint32(4, true) !== input.byteLength ||
        v.getBigUint64(8, true) !== oldPc || v.getBigUint64(24, true) !== 0n ||
        v.getUint8(32) !== 0 || v.getUint8(33) !== 0 ||
        v.getUint16(34, true) !== 1 || v.getUint32(36, true) !== 1) return null;

    const fallthrough = v.getBigUint64(16, true);
    const length = fallthrough - oldPc;
    // A single x86 instruction is 1..15 bytes and may not cross the
    // snapshot page. The successor must also be canonical for CIR3 execution.
    if (length < 1n || length > 15n || !canonical(fallthrough) ||
        newPc + length >= CANONICAL_END ||
        (oldPc & 4095n) + length > 4096n || (newPc & 4095n) + length > 4096n) return null;

    const r = HEADER_BYTES;
    const dst = v.getUint8(r + 2);
    const src = v.getUint8(r + 3);
    if (v.getUint8(r) !== COPY_OP || v.getUint8(r + 1) !== 8 ||
        dst >= 16 || src >= 16 || dst === src || v.getUint8(r + 4) !== 0 ||
        v.getUint8(r + 5) !== 0 || v.getUint16(r + 6, true) !== 0 ||
        v.getBigUint64(r + 8, true) !== 0n) return null;

    const result = new Uint8Array(input.byteLength);
    result.set(input);
    const out = new DataView(result.buffer);
    out.setBigUint64(8, newPc, true);
    out.setBigUint64(16, newPc + length, true);
    return result;
  } catch {
    // Detached or otherwise invalid views are never eligible.
    return null;
  }
}
