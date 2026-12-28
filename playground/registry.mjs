// SPDX-License-Identifier: MIT
import { digest, reference } from './public/run/reference.mjs';

const accept = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');
const error = (status, msg, extraHeaders = {}) =>
  new Response(msg, {
    status,
    headers: {
      'cache-control': 'no-store',
      'content-type': 'text/plain',
      'cross-origin-resource-policy': 'same-origin',
      ...extraHeaders,
    },
  });

// Only header acquisition (and the small token response) has a deadline.
// Once a layer response is returned, its body must remain a single stream.
const HEADER_TIMEOUT_MS = 6000;
const RETRY_DELAY_MS = 100;
const transientStatus = (status) => [408, 500, 502, 503, 504].includes(status);
class RegistryConnectionError extends Error {}
async function upstream(url, options, readToken = false) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEADER_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (!readToken || !response.ok) return { response };
    const data = await response.json();
    return { response, data };
  } catch (err) {
    // Invalid JSON is a protocol failure, not a connection retry.
    if (err instanceof SyntaxError) throw err;
    throw new RegistryConnectionError('Registry connection failed');
  } finally {
    clearTimeout(timer);
  }
}

function discard(response) {
  try {
    // Cancellation need not finish before trying the next endpoint.
    response.body?.cancel().catch(() => {});
  } catch {
    // A failed cancellation must not prevent fallback to the next endpoint.
  }
}

async function pull(path, repo, mirror) {
  const headers = { accept: path.includes('/manifests/') ? accept : '*/*', 'Accept-Encoding': 'identity' };
  const host = mirror ? 'mirror.gcr.io' : 'registry-1.docker.io';
  if (!mirror) {
    const { response: auth, data } = await upstream(
      'https://auth.docker.io/token?service=registry.docker.io&scope=repository:' + repo + ':pull',
      { redirect: 'manual' },
      true,
    );
    if (!auth.ok) return { response: auth, transient: transientStatus(auth.status) };
    const { token } = data ?? {};
    if (!token) return { response: error(502, 'Authorization failed'), transient: false };
    headers.Authorization = 'Bearer ' + token;
  }
  let { response: res } = await upstream('https://' + host + path, { headers, redirect: 'manual' });
  if ([302, 303, 307, 308].includes(res.status)) {
    let url;
    try {
      url = new URL(res.headers.get('location'));
    } catch {
      discard(res);
      return { response: error(502, 'Unsupported layer host'), transient: false };
    }
    discard(res);
    if (
      url.protocol !== 'https:' ||
      url.port ||
      url.username ||
      url.password ||
      !/^(?:production\.(?:cloudflare|cloudfront)\.docker\.com|docker-images-prod\.[a-z0-9]+\.r2\.cloudflarestorage\.com|storage\.googleapis\.com)$/.test(
        url.hostname,
      )
    )
      return { response: error(502, 'Unsupported layer host'), transient: false };
    ({ response: res } = await upstream(url, {
      redirect: 'manual',
      headers: { 'Accept-Encoding': 'identity' },
    }));
  }
  return { response: res, transient: transientStatus(res.status) };
}

async function pullWithRecovery(path, repo) {
  // At most two attempts per endpoint. A primary 403/429 goes straight to
  // the mirror; if it fails, preserve the primary rate limit. No recovery
  // occurs after a body is handed out.
  let primaryRateLimit = null;
  for (const mirror of [false, true]) {
    for (let attempt = 0; attempt < 2; ++attempt) {
      let result;
      try {
        result = await pull(path, repo, mirror);
      } catch (err) {
        if (!(err instanceof RegistryConnectionError)) {
          if (mirror && primaryRateLimit) return primaryRateLimit;
          throw err;
        }
        result = { response: error(502, 'Registry connection failed'), transient: true };
      }
      const { response, transient } = result;
      if (response.ok) return response;
      if (!mirror && (response.status === 403 || response.status === 429)) {
        if (response.status === 429) primaryRateLimit = response;
        discard(response);
        break;
      }
      if (!transient || (attempt === 1 && mirror)) {
        if (mirror && primaryRateLimit) {
          discard(response);
          return primaryRateLimit;
        }
        return response;
      }
      discard(response);
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }
  return error(502, 'Registry connection failed');
}

function rateLimitHeaders(response) {
  const headers = {};
  for (const name of ['retry-after', 'ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset']) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return headers;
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
      const res = await pullWithRecovery(path, repo);
      if (!res.ok) {
        const rateHeaders = res.status === 429 ? rateLimitHeaders(res) : {};
        discard(res);
        return error(
          res.status === 429 ? 429 : res.status === 404 || res.status === 401 ? 404 : 502,
          res.status === 429
            ? 'Registry rate limit reached. Please try later.'
            : 'Docker Hub could not supply this public image (' + res.status + ').',
          rateHeaders,
        );
      }
      const limit = blob ? 128 * 1024 * 1024 : 2 * 1024 * 1024;
      const length = Number(res.headers.get('content-length'));
      if (length > limit) {
        discard(res);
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
