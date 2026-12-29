// SPDX-License-Identifier: MIT
// Diagnostic only. Store opaque identities, byte charges and actual outcomes.
// No addresses, module bytes, image contents or guest output leave the worker.
import {readFile, writeFile} from 'node:fs/promises';

function instrument() {
  const make = module => {
    const ids = new Map();
    const events = new Uint32Array(2 * 1048576);
    let size = 0;
    function record(entry, hit) {
      if (size >= events.length) return;
      if (!entry.traceId) {
        let key = module ? entry.hash : entry.key;
        let hash = 0;
        const bytes = module ? entry.bytes : entry.wasm;
        for (let i=0; i<bytes.length; i+=13) hash = Math.imul(hash ^ bytes[i], 0x9e3779b1);
        if (!module) {
          for (const span of [entry.input, entry.page]) {
            if (span) for (let i=0; i<span.length; i+=7) hash = Math.imul(hash ^ span[i], 0x9e3779b1);
          }
          key = String(key) + '/' + entry.limit + '/' + entry.pages;
        }
        key = key + ':' + hash + ':' + bytes.length;
        let id = ids.get(key);
        if (!id) { id = ids.size + 1; ids.set(key,id); }
        entry.traceId = id;
      }
      events[size++] = entry.traceId;
      events[size++] = (module ? entry.bytes.length : entry.payloadBytes) | (hit ? 0x80000000 : 0);
      if (module && (size === 32768 || size === 262144 || size === 1048576 || size === events.length)) {
        const caches = globalThis.traceCaches;
        postMessage({type:'trace',memo:caches.memo.end(),module:caches.module.end()});
      }
    }
    return {record, end() {return events.slice(0,size);}};
  };
  globalThis.traceCaches = {memo:make(false), module:make(true)};
}
async function patch(path, edits) {
  let src = await readFile(path, 'utf8');
  for (const [needle, added] of edits) {
    if (src.split(needle).length !== 2) throw Error('trace anchor ' + needle);
    src = src.replace(needle, needle + added);
  }
  await writeFile(path, src);
}
await patch('dist/run/worker.mjs', [
  ['memo?.snapshot.resetMissBreakdown?.();','(' + instrument.toString() + ')();'],
  ['profile.npmEnd = profilePoint();',`
        const {memo, module} = globalThis.traceCaches;
        postMessage({type:'trace',memo:memo.end(),module:module.end()});
        globalThis.traceCaches = null;`],
]);
await patch('dist/run/linked-memo.mjs', [
  ['function touch(entry) {', 'globalThis.traceCaches?.memo.record(entry,true);'],
  ['entries.set(key, entry);', 'globalThis.traceCaches?.memo.record(entry,false);'],
]);
await patch('dist/modules/@wasys-dev/unkernel/dist/trackb/bounded-module-reuse.mjs', [
  ['++stats.hits;', 'globalThis.traceCaches?.module.record(entry,true);'],
  ['bucket.add(entry);', 'globalThis.traceCaches?.module.record(entry,false);'],
]);
