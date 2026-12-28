// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, webcrypto} from 'node:crypto';
import {resolveImage, withDisk} from '../playground/public/run/disk.mjs';

const enc = new TextEncoder();
const hash = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
function fixture(t) {
  const config = enc.encode(JSON.stringify({os:'linux', architecture:'amd64', config:{Cmd:['sh']}}));
  const layer = new Uint8Array(300000).fill(17);
  const manifest = enc.encode(JSON.stringify({
    schemaVersion:2,
    config:{digest:hash(config), size:config.length},
    layers:[{digest:hash(layer), size:layer.length, mediaType:'application/vnd.oci.image.layer.v1.tar'}],
  }));
  const saved = {fetch:globalThis.fetch, streaming:WebAssembly.instantiateStreaming,
    navigator:Object.getOwnPropertyDescriptor(globalThis,'navigator'),
    crypto:Object.getOwnPropertyDescriptor(globalThis,'crypto')};
  t.after(() => {
    globalThis.fetch = saved.fetch;
    WebAssembly.instantiateStreaming = saved.streaming;
    if (saved.navigator) Object.defineProperty(globalThis,'navigator',saved.navigator);
    else delete globalThis.navigator;
    if (saved.crypto) Object.defineProperty(globalThis,'crypto',saved.crypto);
    else delete globalThis.crypto;
  });
  Object.defineProperty(globalThis,'crypto',{value:webcrypto, configurable:true});
  const requests = [];
  globalThis.fetch = async url => {
    const path = String(url);
    requests.push(path);
    if (path === '/run/unoci.wasm') return new Response('mock wasm');
    if (path.endsWith('/manifests/latest')) return new Response(manifest);
    if (path.endsWith('/' + hash(config))) return new Response(config);
    if (path.endsWith('/' + hash(layer))) return new Response(layer);
    throw Error('unexpected fetch');
  };
  WebAssembly.instantiateStreaming = async (_, imports) => {
    const memory = new WebAssembly.Memory({initial:8});
    new DataView(memory.buffer).setBigUint64(8,4096n,true);
    return {instance:{exports:{memory, wasm_alloc:() => 8192, wasm_free() {},
      erofs_init:() => 0, erofs_next_layer:() => 0, erofs_push:() => 0,
      erofs_ensure_dir:() => 0, erofs_stats_ptr:() => 0,
      erofs_finish:() => imports.env.host_write_part(1,0,4096)}}};
  };
  function file() {
    let data = new Uint8Array();
    return {
      getFile:async () => new Blob([data]),
      async createSyncAccessHandle() {
        return {
          getSize() { return data.length; },
          truncate(n) { data = data.slice(0,n); },
          write(bytes,{at}) {
            if (at + bytes.length > data.length) {
              const next = new Uint8Array(at + bytes.length);
              next.set(data); data = next;
            }
            data.set(bytes,at); return bytes.length;
          },
          flush() {}, close() {},
        };
      },
    };
  }
  const files = new Map();
  const dir = {async getFileHandle(name) {
    if (!files.has(name)) files.set(name,file());
    return files.get(name);
  }};
  const navigator = {
    locks:{request:async (name, options, callback) =>
      (typeof options === 'function' ? options : callback)({name})},
    storage:{getDirectory:async () => ({getDirectoryHandle:async () => dir})},
  };
  Object.defineProperty(globalThis,'navigator',{value:navigator, configurable:true});
  return {requests};
}

test('reports streamed fetch, conversion, disk writes and an explicit ready marker', async t => {
  const {requests} = fixture(t);
  const events = [];
  const opts = {onTiming:e => events.push(e)};
  const image = await resolveImage('alpine', opts);
  const value = await withDisk(image, () => {}, async (disk, markReady) => {
    const bytes = new Uint8Array(4);
    await disk.read(0,[bytes]);
    markReady(); markReady();
    return disk.size;
  }, opts);
  assert.equal(value,4096);
  assert.deepEqual(events.filter(e => e.stage === 'fetch' && e.phase === 'end')
    .map(e => e.role), ['manifest','config','layer']);
  assert(events.some(e => e.stage === 'fetch' && e.phase === 'progress' && e.received === 300000));
  const conversion = events.find(e => e.stage === 'conversion' && e.phase === 'end');
  assert.equal(conversion.outcome,'ok');
  assert(conversion.ms >= 0 && conversion.ms <= conversion.elapsedMs);
  assert(events.some(e => e.stage === 'disk-cache' && e.operation === 'writes' && e.bytes === 4096));
  assert(events.some(e => e.stage === 'disk-cache' && e.operation === 'open' && e.hit === false));
  assert.equal(events.filter(e => e.stage === 'boot' && e.phase === 'end').length,1);
  assert(events.some(e => e.stage === 'boot' && e.outcome === 'ready'));
  assert(requests.includes('/run/unoci.wasm'));

  events.length = 0;
  const before = requests.length;
  await withDisk(image, () => {}, async () => 'done', opts);
  assert.equal(requests.length,before, 'cache hit must not fetch or convert');
  assert(events.some(e => e.stage === 'disk-cache' && e.operation === 'open' && e.hit === true));
  assert(events.some(e => e.stage === 'boot' && e.outcome === 'ready-not-observed'));
  assert(!events.some(e => e.stage === 'conversion'));
});

test('timing is optional and callback failures do not break image handling', async t => {
  fixture(t);
  const image = await resolveImage('alpine');
  await withDisk(image, () => {}, async (disk, markReady) => {
    assert.equal(markReady,undefined);
    assert.equal(disk.size,4096);
  });
  const noisy = {onTiming() { throw Error('diagnostic failed'); }};
  const again = await resolveImage('alpine', noisy);
  await withDisk(again, () => {}, async (disk, markReady) => {
    markReady(); assert.equal(disk.size,4096);
  }, noisy);
});
