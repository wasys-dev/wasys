// SPDX-License-Identifier: MIT
// Decode the CI-only WAFEX_H3_NEARBY_PAIR trace, schema 0x48535001.
// Numeric IR enums are deliberately kept as IDs: their values depend on FEX.
const STOP = [
  'scan bound or end', 'invalid alignment check', 'alignment expression or queue rejected',
  'load rejected', 'store rejected', 'context load rejected',
  'unsupported operation stopped scan', 'start gate rejected'
];
const OUTCOME = [
  'unknown', 'insufficient compatible streams', 'alignment rejected',
  'plan accepted', 'planning skipped by start gate'
];
const LOAD_STATE = [
  'not reached by planner', 'invalid destination register', 'unsupported load type',
  'address resolution failed', 'stream insertion rejected', 'accepted into stream'
];
const GATES = [
  'MRU miss arm', 'no loop or hoisted page', 'terminator seen', 'previous span pending',
  'non-64-bit guest address', 'no hoisted page cache', 'no fast memory',
  'pending stack operation', 'special control overlap', 'dead-flag skip',
  'RMW-paired load', 'load or address rejected by CanStart'
];
const U32_MAX = 0xffffffffn;
const hex = x => '0x' + BigInt.asUintN(64, x).toString(16);
const signed = x => BigInt.asIntN(64, x).toString();
const local = x => x === U32_MAX ? null : x.toString();
function word(x) {
  if (typeof x !== 'string' || !/^0x[0-9a-f]+$/i.test(x))
    throw Error('invalid span trace word');
  const n = BigInt(x);
  if (n < 0n || n > 0xffffffffffffffffn) throw Error('span trace word out of range');
  return n;
}
function code(table, n) {
  return {id: hex(n), meaning: n < BigInt(table.length) ? table[Number(n)] : 'unknown'};
}
function operand(desc, value) {
  const kind = desc >> 56n;
  if (desc === 0n) return {kind: 'absent or unclassified'};
  if (kind === 1n) return {
    kind: 'register', class: hex((desc >> 32n) & 0xffffffn),
    register: (desc & U32_MAX).toString()
  };
  if (kind === 2n) return {
    kind: 'IR node', op: hex(desc & 0x00ffffffffffffffn),
    // Zero also represents a nonconstant node; do not infer a constant.
    valueOrZero: hex(value)
  };
  return {kind: 'unknown', descriptor: hex(desc), value: hex(value)};
}
function load(raw) {
  const w = name => word(raw[name]);
  const state = w('state');
  const resolved = state === 4n || state === 5n ? {
    base: local(w('resolvedBase')), index: local(w('resolvedIndex')),
    shift: w('resolvedShift').toString(), displacement: signed(w('displacement'))
  } : null;
  return {
    op: hex(w('op')), size: hex(w('size')), class: hex(w('class')),
    offsetType: hex(w('offsetType')), scale: w('scale').toString(),
    base: operand(w('baseDescriptor'), w('baseValue')),
    offset: operand(w('offsetDescriptor'), w('offsetValue')),
    state: code(LOAD_STATE, state), resolved
  };
}
function gates(n) {
  const names = GATES.filter((_, i) => (n & (1n << BigInt(i))) !== 0n);
  const unknown = n & ~((1n << BigInt(GATES.length)) - 1n);
  return {mask: hex(n), observed: names, unknownBits: hex(unknown)};
}
function formatRecord(raw) {
  if (!Array.isArray(raw.loads) || raw.loads.length !== 2) throw Error('invalid span load records');
  const w = name => word(raw[name]);
  const stop = w('stop'), outcome = w('outcome');
  const count = w('stream0Count');
  const fallback = outcome === 1n || outcome === 2n || outcome === 4n
    ? 'no whole-span plan; ordinary lowering remains available'
    : outcome === 3n
      ? 'plan accepted; whole-span emission is not established by this record'
      : 'unknown';
  return {
    emitterRIP: hex(w('guestRIP')),
    stop: {...code(STOP, stop), lastOp: hex(w('lastOp')), steps: w('steps').toString()},
    outcome: code(OUTCOME, outcome), fallback,
    memoryCount: w('memoryCount').toString(),
    stream0: count === 0n ? null : {
      base: local(w('stream0Base')), index: local(w('stream0Index')),
      shift: w('stream0Shift').toString(),
      low: signed(w('stream0Low')), high: signed(w('stream0High')),
      count: count.toString()
    },
    stream1Count: w('stream1Count').toString(),
    startGates: gates(w('gates')),
    loads: raw.loads.map(load)
  };
}
export function formatSpanTrace(trace) {
  if (trace === null) return null;
  if (trace.schema !== '0x48535001' || !Array.isArray(trace.records))
    throw Error('unsupported span trace schema');
  return {
    schema: trace.schema, dropped: trace.dropped,
    records: trace.records.map(formatRecord),
    notes: [
      'IR IDs are numeric; the trace does not provide enum names.',
      'The second scalar load may be separated by other operations.',
      'The emitter RIP is a cursor hint, not a proven address for either load.',
      'A stream insertion rejection can mean an additional stream or an excessive span; the record does not distinguish them.',
      'An unsupported operation may end a scan after a usable prefix; inspect outcome before attributing a fallback.'
    ]
  };
}
