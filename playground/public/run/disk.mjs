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
// Optional diagnostics. Pass the same onTiming callback to resolveImage's
// second argument and withDisk's fourth argument. Events use performance.now()
// milliseconds. Fetch includes body reading and digest verification. Conversion
// and disk-cache "open" report exclusive ms, with elapsedMs for inclusive time;
// disk-cache "writes" accounts for synchronous output writes and flushes.
// withDisk calls run(disk, markReady) only when timing is enabled. Call
// markReady() at the actual guest ready marker; run completion is not readiness.
// No clock is read unless a callback is supplied.
function timingFor(onTiming) {
  if (typeof onTiming !== 'function') return null;
  const now = () => performance.now();
  const emit = (event) => {
    try {
      onTiming(event);
    } catch {
      // Diagnostics must not change image handling.
    }
  };
  return {
    now,
    emit,
    begin(stage, detail) {
      const at = now();
      emit({ stage, phase: 'start', at, ...detail });
      return at;
    },
    end(stage, start, detail) {
      const at = now();
      emit({ stage, phase: 'end', at, ms: Math.max(0, at - start), ...detail });
    },
    measure(stage, detail) {
      emit({ stage, phase: 'measure', at: now(), ...detail });
    },
  };
}
async function get(repo, kind, ref, max, size, timing, role, index) {
  const started = timing?.begin('fetch', { role, index, size });
  let total = 0;
  let outcome = 'error',
    lastProgress = 0;
  try {
    const r = await fetch('/api/oci/' + repo + '/' + kind + '/' + ref, { headers: { 'X-Wasys-Image': '1' } });
    if (!r.ok) fail('Registry HTTP ' + r.status + ' · ' + (await r.text()).slice(0, 140));
    if (size !== undefined && (!Number.isSafeInteger(size) || size <= 0 || size > max))
      fail('Invalid descriptor size');
    const bytes = new Uint8Array(size ?? max);
    for await (const chunk of r.body) {
      total += chunk.length;
      if (total > (size ?? max)) fail('Registry response too large');
      bytes.set(chunk, total - chunk.length);
      if (timing && total - lastProgress >= partSize) {
        timing.emit({ stage: 'fetch', phase: 'progress', at: timing.now(), role, index, received: total, size });
        lastProgress = total;
      }
    }
    if (size !== undefined && total !== size) fail('Incomplete registry response');
    const data = bytes.subarray(0, total);
    const id = await sha(data);
    if (digest.test(ref) && ref !== id) fail('SHA-256 mismatch for ' + kind);
    outcome = 'ok';
    return { bytes: data, id };
  } finally {
    timing?.end('fetch', started, { role, index, size, received: total, outcome });
  }
}
function check(desc) {
  if (!digest.test(desc?.digest) || !Number.isSafeInteger(desc.size) || desc.size <= 0 || desc.urls?.length)
    fail('Unsupported image descriptor');
  return desc;
}
const json = (b) => JSON.parse(new TextDecoder().decode(b));
export async function resolveImage(input, { onTiming } = {}) {
  const timing = timingFor(onTiming);
  const { repo, ref } = reference(input);
  let { bytes, id } = await get(repo, 'manifests', ref, 2 * MiB, undefined, timing, 'manifest');
  let manifest = json(bytes);
  if (manifest.manifests) {
    const image = manifest.manifests.find(
      (m) =>
        m.platform?.os === 'linux' &&
        m.platform.architecture === 'amd64' &&
        (!m.platform.variant || m.platform.variant === 'v1'),
    );
    if (!image) fail('No linux/amd64 image in this index');
    ({ bytes, id } = await get(repo, 'manifests', check(image).digest, 2 * MiB, image.size, timing, 'manifest'));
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
  const info = json((await get(repo, 'blobs', check(config).digest, 2 * MiB, config.size, timing, 'config')).bytes);
  if (info.architecture !== 'amd64' || info.os !== 'linux') fail('This playground requires linux/amd64');
  return { repo, id, layers, config: info.config || {}, total };
}

async function convert(image, out, report, timing) {
  const started = timing?.begin('conversion', { layers: image.layers.length });
  const metrics = timing ? { fetchMs: 0, writeMs: 0, written: 0 } : null;
  let outcome = 'error';
  try {
    const size = await convertImage(image, out, report, timing, metrics);
    outcome = 'ok';
    return size;
  } finally {
    if (timing) {
      const elapsedMs = Math.max(0, timing.now() - started);
      // Exclude separately reported OCI fetches and synchronous disk writes.
      // This is wall time, including Wasm initialization and decompression.
      timing.end('conversion', started, {
        ms: Math.max(0, elapsedMs - metrics.fetchMs - metrics.writeMs),
        elapsedMs, fetchMs: metrics.fetchMs, writeMs: metrics.writeMs, outcome,
      });
      timing.measure('disk-cache', { operation: 'writes', ms: metrics.writeMs, bytes: metrics.written, outcome });
    }
  }
}

async function convertImage(image, out, report, timing, metrics) {
  let wasm,
    ioError,
    unpacked = 0,
    received = 0;
  const { instance } = await WebAssembly.instantiateStreaming(fetch('/run/unoci.wasm'), {
    env: {
      host_write_part(no, p, n) {
        const started = timing?.now();
        try {
          const at = (no - 1) * partSize;
          if (no < 1 || n > partSize || at + n > 600 * MiB) fail('Disk exceeds the local size limit');
          if (out.write(new Uint8Array(wasm.memory.buffer, p >>> 0, n), { at }) !== n)
            fail('Short disk write');
          if (metrics) metrics.written += n;
          return 0;
        } catch (e) {
          ioError = e;
          return -1;
        } finally {
          if (metrics) metrics.writeMs += Math.max(0, timing.now() - started);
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
    const fetchStarted = timing?.now();
    let bytes;
    try {
      ({ bytes } = await get(image.repo, 'blobs', layer.digest, 128 * MiB, layer.size, timing, 'layer', index));
    } finally {
      if (metrics) metrics.fetchMs += Math.max(0, timing.now() - fetchStarted);
    }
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
  const flushStarted = timing?.now();
  try {
    out.flush();
  } finally {
    if (metrics) metrics.writeMs += Math.max(0, timing.now() - flushStarted);
  }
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

export async function withDisk(image, report, run, { onTiming } = {}) {
  const timing = timingFor(onTiming);
  const key = image.id.slice(7);
  // Readers can share the immutable file. Never clear the store during boot.
  return navigator.locks.request(store, { mode: 'shared' }, async () => {
    const cacheStarted = timing?.begin('disk-cache', { operation: 'open' });
    let conversionElapsed = 0,
      cacheHit = null,
      cacheOutcome = 'error',
      file;
    try {
      file = await navigator.locks.request(store + key, async () => {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(store, { create: true });
        const imageFile = await dir.getFileHandle(key, { create: true });
        const ready = await dir.getFileHandle(key + '.size', { create: true });
        const size = Number(await (await ready.getFile()).text());
        if (size > 0 && size === (await imageFile.getFile()).size) {
          cacheHit = true;
          report({ cache: 'Hit', size, received: 0 });
        } else {
          cacheHit = false;
          const marker = await ready.createSyncAccessHandle();
          try {
            marker.truncate(0);
            marker.flush();
            const out = await imageFile.createSyncAccessHandle();
            let bytes;
            try {
              out.truncate(0);
              const conversionStarted = timing?.now();
              try {
                bytes = await convert(image, out, report, timing);
              } finally {
                if (timing) conversionElapsed += Math.max(0, timing.now() - conversionStarted);
              }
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
      cacheOutcome = 'ok';
    } finally {
      if (timing) {
        const elapsedMs = Math.max(0, timing.now() - cacheStarted);
        timing.end('disk-cache', cacheStarted, {
          operation: 'open', ms: Math.max(0, elapsedMs - conversionElapsed),
          elapsedMs, conversionElapsed, hit: cacheHit, outcome: cacheOutcome,
        });
      }
    }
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
    // The caller knows when the guest is ready. It may call markReady at
    // that exact output marker; returning from run is not a ready signal.
    const bootStarted = timing?.begin('boot');
    let ready = false;
    const markReady = timing ? () => {
      if (!ready) {
        ready = true;
        timing.end('boot', bootStarted, { outcome: 'ready' });
      }
    } : null;
    try {
      return await (timing ? run(disk, markReady) : run(disk));
    } finally {
      if (timing && !ready) {
        ready = true;
        timing.end('boot', bootStarted, { outcome: 'ready-not-observed' });
      }
      report({ read, reads });
    }
  });
}
