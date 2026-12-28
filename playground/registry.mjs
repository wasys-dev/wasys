// SPDX-License-Identifier: MIT
import { digest, reference } from './public/run/reference.mjs';

const accept = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');
const error = (status, msg) =>
  new Response(msg, {
    status,
    headers: {
      'cache-control': 'no-store',
      'content-type': 'text/plain',
      'cross-origin-resource-policy': 'same-origin',
    },
  });
async function pull(path, repo, mirror) {
  const headers = { accept: path.includes('/manifests/') ? accept : '*/*', 'Accept-Encoding': 'identity' };
  const host = mirror ? 'mirror.gcr.io' : 'registry-1.docker.io';
  if (!mirror) {
    const auth = await fetch(
      'https://auth.docker.io/token?service=registry.docker.io&scope=repository:' + repo + ':pull',
      { redirect: 'manual' },
    );
    if (!auth.ok) return auth;
    const { token } = await auth.json();
    if (!token) return error(502, 'Authorization failed');
    headers.Authorization = 'Bearer ' + token;
  }
  let res = await fetch('https://' + host + path, { headers, redirect: 'manual' });
  if ([302, 303, 307, 308].includes(res.status)) {
    const url = new URL(res.headers.get('location'));
    await res.body?.cancel();
    if (
      url.protocol !== 'https:' ||
      url.port ||
      url.username ||
      url.password ||
      !/^(?:production\.(?:cloudflare|cloudfront)\.docker\.com|docker-images-prod\.[a-z0-9]+\.r2\.cloudflarestorage\.com|storage\.googleapis\.com)$/.test(
        url.hostname,
      )
    )
      return error(502, 'Unsupported layer host');
    res = await fetch(url, { redirect: 'manual', headers: { 'Accept-Encoding': 'identity' } });
  }
  return res;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/oci/')) return env.ASSETS.fetch(request);
    if (
      request.method !== 'GET' ||
      request.headers.get('X-Wasys-Image') !== '1' ||
      (request.headers.has('Origin') && request.headers.get('Origin') !== url.origin)
    )
      return error(403, 'Use the Wasys playground');
    if (url.pathname.length > 512) return error(400, 'Invalid request');
    const match = /^\/api\/oci\/(.+)\/(manifests|blobs)\/([^/]+)$/.exec(url.pathname);
    if (!match || url.search) return error(400, 'Invalid request');
    const [, repo, kind, ref] = match;
    const blob = kind === 'blobs';
    try {
      if (reference(repo).repo !== repo || (!digest.test(ref) && (blob || !/^[\w][\w.-]{0,127}$/.test(ref))))
        throw Error();
    } catch {
      return error(400, 'Invalid Docker Hub reference');
    }
    const key = new Request(url.href);
    const hit = await globalThis.caches?.default?.match(key);
    if (hit) return hit;
    try {
      const path = '/v2/' + repo + '/' + kind + '/' + ref;
      let res = await pull(path, repo, false).catch(() => error(502, 'Hub offline'));
      if (!res.ok && (res.status === 429 || res.status >= 500 || res.status === 403)) {
        await res.body?.cancel();
        res = await pull(path, repo, true);
      }
      if (!res.ok) {
        await res.body?.cancel();
        return error(
          res.status === 429 ? 429 : res.status === 404 || res.status === 401 ? 404 : 502,
          res.status === 429
            ? 'Registry rate limit reached. Please try later.'
            : 'Docker Hub could not supply this public image (' + res.status + ').',
        );
      }
      const limit = blob ? 128 * 1024 * 1024 : 2 * 1024 * 1024;
      const length = Number(res.headers.get('content-length'));
      if (length > limit) {
        await res.body.cancel();
        return error(413, 'Image layer too large');
      }
      const headers = {
        'Content-Type': blob ? 'application/octet-stream' : 'application/json',
        'Cache-Control': 'public, no-transform, max-age=' + (digest.test(ref) ? 86400 : 60),
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'attachment',
        'Cross-Origin-Resource-Policy': 'same-origin',
      };
      const response = new Response(res.body, { headers });
      // Keep large and unknown-size layer transfers on a single streaming path.
      if (globalThis.caches?.default && (!blob || (length > 0 && length <= 32 * 1024 * 1024)))
        ctx.waitUntil(caches.default.put(key, response.clone()).catch(() => {}));
      return response;
    } catch {
      return error(502, 'Registry connection failed');
    }
  },
};
