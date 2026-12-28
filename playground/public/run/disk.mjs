// SPDX-License-Identifier: MIT
import { digest, reference } from './reference.mjs';
const MiB = 1024 * 1024,
  partSize = 256 * 1024,
  store = 'wasys-erofs-v1';
const text = new TextEncoder();
const fail = (msg) => {
  throw Error(msg);
};
const sha = async (bytes) =>
  'sha256:' +
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
async function get(repo, kind, ref, max, size) {
  const r = await fetch('/api/oci/' + repo + '/' + kind + '/' + ref, { headers: { 'X-Wasys-Image': '1' } });
  if (!r.ok) fail('Registry HTTP ' + r.status + ' · ' + (await r.text()).slice(0, 140));
  if (size !== undefined && (!Number.isSafeInteger(size) || size <= 0 || size > max))
    fail('Invalid descriptor size');
  const bytes = new Uint8Array(size ?? max);
  let total = 0;
  for await (const chunk of r.body) {
    total += chunk.length;
    if (total > (size ?? max)) fail('Registry response too large');
    bytes.set(chunk, total - chunk.length);
  }
  if (size !== undefined && total !== size) fail('Incomplete registry response');
  const data = bytes.subarray(0, total);
  const id = await sha(data);
  if (digest.test(ref) && ref !== id) fail('SHA-256 mismatch for ' + kind);
  return { bytes: data, id };
}
function check(desc) {
  if (!digest.test(desc?.digest) || !Number.isSafeInteger(desc.size) || desc.size <= 0 || desc.urls?.length)
    fail('Unsupported image descriptor');
  return desc;
}
const json = (b) => JSON.parse(new TextDecoder().decode(b));
export async function resolveImage(input) {
  const { repo, ref } = reference(input);
  let { bytes, id } = await get(repo, 'manifests', ref, 2 * MiB);
  let manifest = json(bytes);
  if (manifest.manifests) {
    const image = manifest.manifests.find(
      (m) =>
        m.platform?.os === 'linux' &&
        m.platform.architecture === 'amd64' &&
        (!m.platform.variant || m.platform.variant === 'v1'),
    );
    if (!image) fail('No linux/amd64 image in this index');
    ({ bytes, id } = await get(repo, 'manifests', check(image).digest, 2 * MiB, image.size));
    manifest = json(bytes);
  }
  const { config, layers } = manifest;
  if (manifest.schemaVersion !== 2 || !Array.isArray(layers) || !layers.length || layers.length > 40)
    fail('Expected a Docker v2 or OCI image with 1–40 layers');
  let total = 0;
  for (const layer of layers) {
    check(layer);
    if (
      !/^(?:application\/vnd\.oci\.image\.layer\.v1\.tar(?:\+gzip)?|application\/vnd\.docker\.image\.rootfs\.diff\.tar(?:\.gzip)?)$/.test(
        layer.mediaType,
      )
    )
      fail('Only tar and gzip layers are supported');
    total += layer.size;
    if (total > 128 * MiB)
      fail('Image exceeds 128 MiB total download');
  }
  const info = json((await get(repo, 'blobs', check(config).digest, 2 * MiB, config.size)).bytes);
  if (info.architecture !== 'amd64' || info.os !== 'linux') fail('This playground requires linux/amd64');
  return { repo, id, layers, config: info.config || {}, total };
}

async function convert(image, out, report) {
  let wasm,
    ioError,
    unpacked = 0,
    received = 0;
  const { instance } = await WebAssembly.instantiateStreaming(fetch('/run/unoci.wasm'), {
    env: {
      host_write_part(no, p, n) {
        try {
          const at = (no - 1) * partSize;
          if (no < 1 || n > partSize || at + n > 600 * MiB) fail('Disk exceeds the local size limit');
          if (out.write(new Uint8Array(wasm.memory.buffer, p >>> 0, n), { at }) !== n)
            fail('Short disk write');
          return 0;
        } catch (e) {
          ioError = e;
          return -1;
        }
      },
    },
  });
  wasm = instance.exports;
  function ok(rc) {
    if (ioError) throw ioError;
    if (rc === -2) fail('Image exceeds the unpacked size or file limit');
    if (rc) fail('EROFS conversion failed (' + rc + ')');
  }
  function withBytes(bytes, fn) {
    const p = wasm.wasm_alloc(bytes.length) >>> 0;
    try {
      new Uint8Array(wasm.memory.buffer, p, bytes.length).set(bytes);
      ok(fn(p, bytes.length));
    } finally {
      wasm.wasm_free(p, bytes.length);
    }
  }
  withBytes(text.encode('kwroot'), (p, n) => wasm.erofs_init(partSize, 1, p, n, 512, 100000));
  for (const [index, layer] of image.layers.entries()) {
    if (index) ok(wasm.erofs_next_layer());
    report({ stage: 'Verifying layer ' + (index + 1) + ' / ' + image.layers.length });
    const { bytes } = await get(image.repo, 'blobs', layer.digest, 128 * MiB, layer.size);
    received += bytes.length;
    report({ stage: 'Converting layer ' + (index + 1) + ' / ' + image.layers.length, received });
    // Feed only verified bytes, without another whole-layer Blob copy.
    let next = 0;
    let stream = new ReadableStream({
      pull(controller) {
        const end = Math.min(next + partSize, bytes.length);
        controller.enqueue(bytes.subarray(next, end));
        next = end;
        if (next === bytes.length) controller.close();
      },
    });
    if (layer.mediaType.endsWith('gzip')) stream = stream.pipeThrough(new DecompressionStream('gzip'));
    for await (const c of stream) {
      unpacked += c.length;
      if (unpacked > 512 * MiB) fail('Unpacked layers exceed 512 MiB');
      if (c.length) withBytes(c, wasm.erofs_push);
    }
  }
  for (const dir of ['dev', 'proc', 'sys', 'tmp'])
    withBytes(text.encode(dir), (p, n) => wasm.erofs_ensure_dir(p, n, 0o755));
  ok(wasm.erofs_finish());
  const size = Number(
    new DataView(wasm.memory.buffer).getBigUint64((wasm.erofs_stats_ptr() >>> 0) + 8, true),
  );
  if (!size || size % 4096 || size !== out.getSize()) fail('Incomplete EROFS output');
  out.flush();
  return size;
}

export async function clearCache() {
  return navigator.locks.request(store, { ifAvailable: true }, async (lock) => {
    if (!lock) fail('Stop other running images first');
    const root = await navigator.storage.getDirectory();
    try {
      await root.removeEntry(store, { recursive: true });
    } catch (e) {
      if (e.name !== 'NotFoundError') throw e;
    }
  });
}

export async function withDisk(image, report, run) {
  const key = image.id.slice(7);
  // Readers can share the immutable file. Never clear the store during boot.
  return navigator.locks.request(store, { mode: 'shared' }, async () => {
    const file = await navigator.locks.request(store + key, async () => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(store, { create: true });
      const imageFile = await dir.getFileHandle(key, { create: true });
      const ready = await dir.getFileHandle(key + '.size', { create: true });
      const size = Number(await (await ready.getFile()).text());
      if (size > 0 && size === (await imageFile.getFile()).size) {
        report({ cache: 'Hit', size, received: 0 });
      } else {
        const marker = await ready.createSyncAccessHandle();
        try {
          marker.truncate(0);
          marker.flush();
          const out = await imageFile.createSyncAccessHandle();
          let bytes;
          try {
            out.truncate(0);
            bytes = await convert(image, out, report);
          } finally {
            out.close();
          }
          const markerBytes = text.encode(String(bytes));
          if (marker.write(markerBytes, { at: 0 }) !== markerBytes.length) fail('Short cache commit');
          marker.flush();
          report({ cache: 'Saved', size: bytes });
        } finally {
          marker.close();
        }
      }
      return imageFile.getFile();
    });
    let read = 0,
      reads = 0;
    const disk = {
      size: file.size,
      readOnly: true,
      async read(offset, views) {
        const n = views.reduce((sum, v) => sum + v.byteLength, 0);
        if (!Number.isSafeInteger(offset) || offset < 0 || offset + n > file.size) fail('Read outside image');
        const bytes = new Uint8Array(await file.slice(offset, offset + n).arrayBuffer());
        if (bytes.length !== n) fail('Short disk read');
        let i = 0;
        for (const view of views) {
          view.set(bytes.subarray(i, i + view.byteLength));
          i += view.byteLength;
        }
        read += n;
        reads++;
        if (reads % 16 === 1) report({ read, reads });
      },
      write() {
        fail('Read-only image');
      },
    };
    try {
      return await run(disk);
    } finally {
      report({ read, reads });
    }
  });
}
