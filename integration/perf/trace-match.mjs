// SPDX-License-Identifier: MIT
// Diagnostic only: these matches must never authorize or supply a translation.
import {createHash} from 'node:crypto';

function ordinaryBytes(value) {
  return value instanceof Uint8Array &&
    Object.prototype.toString.call(value.buffer) === '[object ArrayBuffer]' &&
    value.byteLength > 0 && value.byteLength <= 4096;
}

function optionKey(args) {
  if (args.length === 4) return {key:'absent', cold:false};
  if (args.length !== 5) return null;
  const options = args[4];
  if (options === undefined) return {key:'undefined', cold:false};
  if (!options || Object.getPrototypeOf(options) !== Object.prototype) return null;
  const keys = Reflect.ownKeys(options);
  if (keys.length > 32 || keys.some(k => typeof k !== 'string' || k.length > 128)) return null;
  const fields = [];
  let cold = false;
  for (const key of keys.sort()) {
    const d = Object.getOwnPropertyDescriptor(options, key);
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) return null;
    const value = d.value;
    let tag;
    if (value === null) tag = ['null'];
    else if (value === undefined) tag = ['undefined'];
    else if (typeof value === 'boolean') tag = ['boolean', value];
    else if (typeof value === 'string' && value.length <= 256) tag = ['string', value];
    else if (typeof value === 'number' && Number.isFinite(value))
      tag = ['number', Object.is(value, -0) ? '-0' : String(value)];
    else if (typeof value === 'bigint' && value >= -(1n << 64n) && value < (1n << 64n))
      tag = ['bigint', String(value)];
    else return null;
    if (key === 'coldTrial') cold = value === true;
    fields.push([key, tag]);
  }
  return {key:JSON.stringify(fields), cold};
}

function kindOf(record) {
  try {
    return Object.getOwnPropertyDescriptor(record?.args?.[4] ?? {}, 'coldTrial')?.value === true
      ? 'cold' : 'jit';
  } catch { return 'jit'; }
}

function pcOf(record) {
  try {
    const pc = record?.args?.[0];
    return typeof pc === 'bigint' && pc >= 0n && pc < (1n << 47n) ? pc : null;
  } catch { return null; }
}

function parse(record) {
  try {
    if (!record || !Array.isArray(record.args)) return null;
    const [pc, input, limit, pages] = record.args;
    if (typeof pc !== 'bigint' || pc < 0n || pc >= (1n << 47n) || !ordinaryBytes(input) ||
        !Number.isSafeInteger(limit) || limit <= 0 || limit > 256 ||
        !Number.isSafeInteger(pages) || pages <= 0 || pages > 262144) return null;
    const options = optionKey(record.args);
    if (!options) return null;
    const page = record.page;
    if (page !== null && (!page || typeof page.base !== 'bigint' || page.base < 0n ||
        page.base >= (1n << 47n) || (page.base & 4095n) !== 0n || !ordinaryBytes(page.bytes)))
      return null;
    // Lengths delimit the two byte strings. A digest only selects a bucket;
    // matches below also compare the complete input and page bytes.
    const hash = createHash('sha256').update(input);
    if (page) hash.update(page.bytes);
    const digest = hash.digest('hex');
    const group = JSON.stringify([Number(pc & 4095n), limit, pages, options.key,
      input.byteLength, page ? page.bytes.byteLength : 0, digest]);
    const address = `${pc}:${page ? page.base : '-'}`;
    return {pc, input, page, group, address, kind:options.cold ? 'cold' : 'jit'};
  } catch { return null; }
}

function sameContent(a, b) {
  return Buffer.compare(a.input, b.input) === 0 &&
    (!a.page ? !b.page : !!b.page && Buffer.compare(a.page.bytes, b.page.bytes) === 0);
}

export function compareTraces(training, actual, onMovedCold) {
  if (!Array.isArray(training) || !Array.isArray(actual))
    throw new TypeError('training and actual must be trace arrays');
  const groups = new Map();
  const trainingPcs = new Set();
  let invalidTraining = 0;
  for (const record of training) {
    const pc = pcOf(record);
    if (pc !== null) trainingPcs.add(pc);
    const item = parse(record);
    if (!item) { invalidTraining++; continue; }
    let bucket = groups.get(item.group);
    if (!bucket) groups.set(item.group, bucket = []);
    let match = bucket.find(group => sameContent(group.item, item));
    if (!match) bucket.push(match = {item, record, addresses:new Set()});
    match.addresses.add(item.address);
  }
  const empty = () => ({total:0, exact:0, relocated:0, unmatched:0, samePc:0, invalid:0});
  const result = {cold:empty(), jit:empty(), invalidTraining};
  for (const record of actual) {
    const item = parse(record);
    const counts = result[item?.kind ?? kindOf(record)];
    counts.total++;
    const pc = item?.pc ?? pcOf(record);
    if (pc !== null && trainingPcs.has(pc)) counts.samePc++;
    if (!item) { counts.invalid++; counts.unmatched++; continue; }
    const bucket = groups.get(item.group);
    const match = bucket?.find(group => sameContent(group.item, item));
    if (!match) counts.unmatched++;
    else if (match.addresses.has(item.address)) counts.exact++;
    else {
      counts.relocated++;
      if (item.kind === 'cold' && !record.page && !match.record.page)
        onMovedCold?.(match.record, record);
    }
  }
  return result;
}
