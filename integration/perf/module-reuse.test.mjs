// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {createModuleReuse} from './module-reuse.mjs';

const base = Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00);

function customModule(tag) {
  const bytes = new Uint8Array(base.length + 2 + 2 + tag.length);
  bytes.set(base, 0);
  bytes.set([0x00, 2 + tag.length, 0x01, 0x78], base.length);
  bytes.set(tag, base.length + 4);
  return bytes;
}

function hashBytes(bytes) {
  let hash = 0x811c9dc5;
  hash = Math.imul(hash ^ bytes.length, 0x01000193) >>> 0;
  let i = 0;
  const end = bytes.length - (bytes.length & 3);
  for (; i < end; i += 4) {
    const word = bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24);
    hash = Math.imul(hash ^ word, 0x01000193) >>> 0;
  }
  for (; i < bytes.length; ++i)
    hash = Math.imul(hash ^ bytes[i], 0x01000193) >>> 0;
  return hash;
}

function findHashCollision() {
  const seen = new Map();
  for (let i = 0; i < 300000; ++i) {
    let x = (i + 1) >>> 0;
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    const y = (Math.imul(x ^ 0x9e3779b9, 0x85ebca6b) ^ (x >>> 13)) >>> 0;
    const bytes = customModule(Uint8Array.of(x & 0xff, (x >>> 8) & 0xff,
                                             (x >>> 16) & 0xff, x >>> 24,
                                             y & 0xff, (y >>> 8) & 0xff,
                                             (y >>> 16) & 0xff, y >>> 24));
    const hash = hashBytes(bytes);
    const prior = seen.get(hash);
    if (prior) {
      let equal = prior.length === bytes.length;
      for (let j = 0; equal && j < bytes.length; ++j) equal = prior[j] === bytes[j];
      if (!equal) return [prior, bytes];
    } else {
      seen.set(hash, bytes);
    }
  }
  throw new Error('failed to find deterministic 32-bit hash collision');
}

// Byte ownership and fresh-instance semantics: the cache returns a Module,
// while callers remain responsible for creating independent Instances.
const cache = createModuleReuse({maxModules: 8, maxBytes: 1024});
const stable = customModule(Uint8Array.of(0x11, 0x22, 0x33));
const mutableInput = new Uint8Array(stable);
const moduleA = cache.compile(mutableInput);
mutableInput.fill(0);
assert.equal(cache.compile(stable), moduleA);
const instA = new WebAssembly.Instance(moduleA);
const instB = new WebAssembly.Instance(cache.compile(stable));
assert.notEqual(instA, instB);

// A real 32-bit hash collision must still compile and retain distinct modules.
const [collisionA, collisionB] = findHashCollision();
assert.notDeepEqual(collisionA, collisionB);
assert.equal(hashBytes(collisionA), hashBytes(collisionB));
const collisionCache = createModuleReuse({maxModules: 8, maxBytes: 1024});
const moduleCollisionA = collisionCache.compile(collisionA);
const moduleCollisionB = collisionCache.compile(collisionB);
assert.notEqual(moduleCollisionA, moduleCollisionB);
const moduleCollisionAAgain = collisionCache.compile(collisionA);
assert.notEqual(moduleCollisionAAgain, moduleCollisionA);
assert.notEqual(moduleCollisionAAgain, moduleCollisionB);
const collisionStats = collisionCache.snapshot();
assert.equal(collisionStats.hits, 0);
assert.equal(collisionStats.misses, 3);
assert.equal(collisionStats.collisions, 2);

// Exact LRU and byte budget: touch A, then inserting C evicts older B.
const limited = createModuleReuse({maxModules: 8, maxBytes: 30});
const aBytes = base;
const bBytes = customModule(Uint8Array.of(1, 2, 3));
const cBytes = customModule(Uint8Array.of(4, 5, 6));
const moduleLimitedA = limited.compile(aBytes);
const moduleLimitedB = limited.compile(bBytes);
assert.equal(limited.compile(aBytes), moduleLimitedA);
limited.compile(cBytes);
assert.equal(limited.snapshot().cachedModules, 2);
assert.ok(limited.snapshot().cachedBytes <= 30);
assert.equal(limited.snapshot().evictions, 1);
const recompiledB = limited.compile(bBytes);
assert.notEqual(recompiledB, moduleLimitedB);
assert.ok(limited.snapshot().cachedBytes <= 30);

// Failed and oversized compiles cannot evict or exceed the byte budget.
const beforeError = limited.snapshot();
assert.throws(() => limited.compile(Uint8Array.of(1, 2, 3)));
const afterError = limited.snapshot();
assert.equal(afterError.compileErrors, beforeError.compileErrors + 1);
assert.equal(afterError.cachedBytes, beforeError.cachedBytes);
const oversize = createModuleReuse({maxModules: 2, maxBytes: 8});
oversize.compile(customModule(Uint8Array.of(7, 8, 9)));
oversize.compile(customModule(Uint8Array.of(7, 8, 9)));
assert.equal(oversize.snapshot().oversizeBypasses, 2);
assert.equal(oversize.snapshot().cachedModules, 0);

console.log('MODULE_REUSE_TEST_OK');
