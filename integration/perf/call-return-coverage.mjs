// SPDX-License-Identifier: MIT
// CI-only observation of the exact Wasm decision tree emitted by #140.
// Rewrite only a complete, recognized tree in the fixed public fixture.
// No guest memory, permissions, function indices, or branch depths change.
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';

const FIRST = 0x29d00000n, LAST = FIRST + 4096n;
const NAMES = ['__call_return_roots', '__call_return_hits', '__call_return_tmp'];

function leb(bytes, p, signed = false) {
  let value = 0n, shift = 0n;
  for (let n = 0; n < 10 && p < bytes.length; ++n) {
    const b = bytes[p++];
    value |= BigInt(b & 127) << shift;
    shift += 7n;
    if (!(b & 128)) {
      if (signed && (b & 64)) value -= 1n << shift;
      return [value, p];
    }
  }
  throw Error('invalid Wasm LEB');
}
function u(bytes, p) {
  const [v, end] = leb(bytes, p);
  if (v > 0xffffffffn) throw Error('invalid Wasm u32');
  return [Number(v), end];
}
function enc(n) {
  const out = [];
  do { const b = n & 127; n = Math.floor(n / 128); out.push(b | (n ? 128 : 0)); } while (n);
  return Buffer.from(out);
}
function name(s) {
  const b = Buffer.from(s);
  return Buffer.concat([enc(b.length), b]);
}
function sections(b) {
  if (!b.subarray(0, 8).equals(Buffer.from([0,97,115,109,1,0,0,0]))) throw Error('not Wasm');
  const out = [];
  for (let p = 8; p < b.length;) {
    const id = b[p++];
    const [len, start] = u(b, p);
    if (start + len > b.length) throw Error('bad section');
    out.push({id, body:b.subarray(start, start + len)});
    p = start + len;
  }
  return out;
}
function pack(ss) {
  return Buffer.concat([Buffer.from([0,97,115,109,1,0,0,0]),
    ...ss.flatMap(s => [Buffer.from([s.id]), enc(s.body.length), s.body])]);
}
function appendVector(ss, id, extra, n) {
  let s = ss.find(s => s.id === id);
  if (!s) {
    s = {id, body:enc(0)};
    const i = ss.findIndex(x => x.id !== 0 && x.id > id);
    ss.splice(i < 0 ? ss.length : i, 0, s);
  }
  const [count, p] = u(s.body, 0);
  s.body = Buffer.concat([enc(count + n), s.body.subarray(p), ...extra]);
  return count;
}
function comparison(b, p) {
  if (b[p++] !== 0x20) throw Error('local.get');
  let local; [local, p] = u(b, p);
  if (b[p++] !== 0x42) throw Error('i64.const');
  let rip; [rip, p] = leb(b, p, true);
  const op = b[p++];
  if (op !== 0x51 && op !== 0x54) throw Error('comparison');
  return {local, rip, op, end:p};
}
function parseTree(b, start, sites) {
  const pivots = [], checks = [], seen = new Set();
  let scratch;
  function sequence(p, depth) {
    if (depth > 16) throw Error('tree depth');
    while (b[p] === 0x20) {
      const c = comparison(b, p);
      if (scratch === undefined) scratch = c.local;
      if (c.local !== scratch || !sites.has(c.rip)) throw Error('different operand');
      p = c.end;
      if (c.op === 0x54) {
        pivots.push(p);
        if (b[p++] !== 0x04 || b[p++] !== 0x40) throw Error('if');
        p = sequence(p, depth + 1);
        if (b[p++] !== 0x05) throw Error('else');
        p = sequence(p, depth + 1);
        if (b[p++] !== 0x0b) throw Error('end');
      } else {
        if (seen.has(c.rip)) throw Error('duplicate target');
        seen.add(c.rip);
        checks.push(p); // immediately after i64.eq, before its consumer
        if (b[p] === 0x0d) {
          ++p; [, p] = u(b, p); // br_if
        } else {
          // Non-direct block: if; i64.const/local.get; local.set; br; end.
          if (b[p++] !== 0x04 || b[p++] !== 0x40) throw Error('leaf if');
          const value = b[p++];
          if (value === 0x42) [, p] = leb(b, p, true);
          else if (value === 0x20) [, p] = u(b, p);
          else throw Error('leaf value');
          if (b[p++] !== 0x21) throw Error('local.set');
          [, p] = u(b, p);
          if (b[p++] !== 0x0c) throw Error('br');
          [, p] = u(b, p);
          if (b[p++] !== 0x0b) throw Error('leaf end');
        }
      }
      if (depth === 0) return p;
    }
    return p;
  }
  try {
    const end = sequence(start, 0);
    // One tree excludes the first two straight-line candidates.
    if (pivots.length < 4 || checks.length !== sites.size - 2 || b[end - 1] !== 0x0b) return null;
    return {start, end, checks};
  } catch { return null; }
}
function findTrees(b, sites, diag) {
  const trees = [];
  for (let p = 0; p < b.length; ++p) {
    if (b[p] !== 0x20) continue;
    let c;
    try { c = comparison(b, p); } catch { continue; }
    if (c.op !== 0x54 || !sites.has(c.rip) || b[c.end] !== 0x04 || b[c.end + 1] !== 0x40) continue;
    ++diag.pivotCandidates;
    const t = parseTree(b, p, sites);
    if (t) { trees.push(t); p = t.end - 1; }
    else ++diag.rejectedPivots;
  }
  return trees;
}
function codeBodies(body, sites, diag) {
  const [n, begin] = u(body, 0);
  const result = [];
  let p = begin;
  for (let i = 0; i < n; ++i) {
    const [size, start] = u(body, p);
    const bytes = body.subarray(start, start + size);
    if (bytes.length !== size) throw Error('bad function size');
    const [groups, locals] = u(bytes, 0);
    let at = locals;
    for (let j = 0; j < groups; ++j) {
      [, at] = u(bytes, at);
      // Wafex emits numeric/vector single-byte local types.
      if (![0x7f,0x7e,0x7d,0x7c,0x7b].includes(bytes[at++])) throw Error('local type');
    }
    result.push({bytes, trees:findTrees(bytes.subarray(at), sites, diag).map(t => ({
      start:t.start + at, end:t.end + at, checks:t.checks.map(p => p + at),
    }))});
    p = start + size;
  }
  if (p !== body.length) throw Error('code section size');
  return result;
}
function rewriteCode(bodies, firstGlobal) {
  const [root, hit, tmp] = [firstGlobal, firstGlobal + 1, firstGlobal + 2];
  const get = n => Buffer.concat([Buffer.from([0x23]), enc(n)]);
  const set = n => Buffer.concat([Buffer.from([0x24]), enc(n)]);
  const rootInc = Buffer.concat([get(root), Buffer.from([0x41,1,0x6a]), set(root)]);
  const hitAdd = Buffer.concat([set(tmp), get(hit), get(tmp), Buffer.from([0x6a]), set(hit), get(tmp)]);
  const chunks = [enc(bodies.length)];
  for (const {bytes, trees} of bodies) {
    const edits = [];
    for (const t of trees) {
      edits.push([t.start, rootInc]);
      for (const p of t.checks) edits.push([p, hitAdd]);
    }
    edits.sort((a,b) => a[0] - b[0]);
    const parts = [];
    let pos = 0;
    for (const [p, insert] of edits) {
      if (p < pos) throw Error('overlapping edits');
      parts.push(bytes.subarray(pos, p), insert);
      pos = p;
    }
    parts.push(bytes.subarray(pos));
    const rewritten = Buffer.concat(parts);
    chunks.push(enc(rewritten.length), rewritten);
  }
  return Buffer.concat(chunks);
}
function patchModule(input, sites, NativeModule, diag) {
  const b = Buffer.from(input.buffer ?? input, input.byteOffset ?? 0, input.byteLength);
  const ss = sections(b);
  const code = ss.find(s => s.id === 10);
  if (!code) return null;
  const bodies = codeBodies(code.body, sites, diag);
  const trees = bodies.reduce((n, x) => n + x.trees.length, 0);
  if (!trees) return null;
  const original = new NativeModule(b);
  const imports = NativeModule.imports(original).filter(x => x.kind === 'global').length;
  const exports = new Set(NativeModule.exports(original).map(x => x.name));
  if (NAMES.some(n => exports.has(n))) throw Error('diagnostic export collision');
  const globalSec = ss.find(s => s.id === 6);
  const defined = globalSec ? u(globalSec.body, 0)[0] : 0;
  const first = imports + defined;
  code.body = rewriteCode(bodies, first);
  const global = Buffer.from([0x7f,1,0x41,0,0x0b]);
  assert.equal(appendVector(ss, 6, [global,global,global], 3), defined);
  appendVector(ss, 7, NAMES.map((n,i) => Buffer.concat([name(n),Buffer.from([3]),enc(first+i)])), 3);
  // Offset-sensitive hints no longer describe the instrumented code.
  const filtered = ss.filter(s => {
    if (s.id !== 0) return true;
    const [len,p] = u(s.body, 0);
    return s.body.subarray(p,p+len).toString() !== 'metadata.code.branch_hint';
  });
  return {bytes:pack(filtered), trees};
}

export function createCallReturnCoverage(file) {
  const sites = new Set(JSON.parse(readFileSync(file, 'utf8')).map(BigInt));
  assert.equal(sites.size, 13);
  for (const p of sites) assert(p >= FIRST && p < LAST);
  const NativeModule = WebAssembly.Module, NativeInstance = WebAssembly.Instance;
  const modules = new WeakMap(), counters = [];
  let active = false, pending = false, compiledTrees = 0, compiledModules = 0;
  const diag = {targetCompiles:0, targetInstalls:0, targetModules:0, pivotCandidates:0, rejectedPivots:0};
  const WrappedModule = new Proxy(NativeModule, {
    construct(target, args) {
      if (!active) return Reflect.construct(target, args);
      ++diag.targetModules;
      const patched = patchModule(args[0], sites, NativeModule, diag);
      if (!patched) return Reflect.construct(target, args);
      const module = new NativeModule(patched.bytes);
      modules.set(module, true);
      compiledTrees += patched.trees;
      ++compiledModules;
      return module;
    },
  });
  const WrappedInstance = new Proxy(NativeInstance, {
    construct(target, args) {
      const instance = Reflect.construct(target, args);
      if (modules.has(args[0])) {
        if (counters.length >= 256) throw Error('too many diagnostic instances');
        counters.push(NAMES.slice(0,2).map(n => instance.exports[n]));
      }
      return instance;
    },
  });
  WebAssembly.Module = WrappedModule;
  WebAssembly.Instance = WrappedInstance;
  function extraImports(imports) {
    const wafex = imports.wafex, unkernel = imports.unkernel;
    assert.equal(typeof wafex.compile_snapshot, 'function');
    assert.equal(typeof unkernel.kw_host_jit_compile, 'function');
    for (const key of ['compile_snapshot','compile_snapshot_2page']) {
      if (typeof wafex[key] !== 'function') continue;
      const fn = wafex[key];
      wafex[key] = function (...args) {
        pending = false;
        const r = Reflect.apply(fn, this, args);
        const pc = BigInt(args[0]);
        pending = typeof r === 'number' && r >= 8 && pc >= FIRST && pc < LAST;
        if (pending) ++diag.targetCompiles;
        return r;
      };
    }
    const install = unkernel.kw_host_jit_compile;
    unkernel.kw_host_jit_compile = function (...args) {
      const old = active;
      active = pending;
      if (active) ++diag.targetInstalls;
      pending = false;
      try { return Reflect.apply(install, this, args); }
      finally { active = old; }
    };
  }
  function snapshot() {
    const roots = counters.reduce((n,[r]) => n + (r.value >>> 0), 0);
    const hits = counters.reduce((n,[,h]) => n + (h.value >>> 0), 0);
    assert(roots >= hits);
    return {...diag, compiledModules, compiledTrees, roots, hits, misses:roots-hits};
  }
  function close() {
    WebAssembly.Module = NativeModule;
    WebAssembly.Instance = NativeInstance;
  }
  return {extraImports, snapshot, close};
}
