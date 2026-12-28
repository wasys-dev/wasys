// SPDX-License-Identifier: MIT
// CI only. Freeze one amd64 Node image for all four fresh browser processes.
// The browser still resolves the manifest, verifies the layers and converts the disk.
import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {join} from 'node:path';
import registry from '../registry.mjs';

export default {
  async fetch(request, env, ctx) {
    const dir = process.env.PAIRED_OCI;
    const path = new URL(request.url).pathname;
    if (!dir || !/^\/api\/oci\/library\/node\/(manifests|blobs)\/(26-alpine|sha256:[0-9a-f]{64})$/.test(path))
      return registry.fetch(request, env, ctx);
    const file = join(dir, path.split('/').slice(-2).join('-'));
    const ref = path.split('/').at(-1);
    const verify = bytes => {
      const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
      if (ref !== '26-alpine' && ref !== digest) throw Error('Invalid OCI digest');
      console.log('PAIRED_OCI', ref, digest, bytes.length);
    };
    let bytes;
    try {
      bytes = await readFile(file);
      verify(bytes);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (process.env.PAIRED_OFFLINE === '1') return new Response('Missing paired fixture', {status:503});
      for (let attempt = 0; attempt < 3; ++attempt) {
        const response = await registry.fetch(request, env, ctx);
        if (response.ok) {
          bytes = Buffer.from(await response.arrayBuffer());
          verify(bytes);
          await mkdir(dir, {recursive:true});
          await writeFile(file, bytes, {flag:'wx'});
          break;
        }
        if (response.status !== 502 || attempt === 2) return response;
        await response.body?.cancel();
        await sleep(2000 * (attempt + 1));
      }
    }
    return new Response(bytes, {headers:{
      'Content-Type':path.includes('/blobs/') ? 'application/octet-stream' : 'application/json',
      'Cross-Origin-Resource-Policy':'same-origin',
    }});
  },
};
