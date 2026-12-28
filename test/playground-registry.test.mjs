// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import registry from '../playground/registry.mjs';

const manifest = '/api/oci/library/alpine/manifests/latest';
const blob = '/api/oci/library/alpine/blobs/sha256:' + '0'.repeat(64);
const request = (path = manifest) => new Request('https://playground.example' + path, {
  headers: {'X-Wasys-Image':'1'},
});
const serve = (path) => registry.fetch(request(path), {}, {waitUntil() {}});
const token = () => Response.json({token:'test-token'});
const response = (status, headers = {}) => new Response('upstream', {status, headers});

function mockFetch(t, fn) {
  const previous = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    const parsed = new URL(url);
    calls.push({host:parsed.hostname, path:parsed.pathname, options});
    return fn(parsed, options, calls);
  };
  t.after(() => { globalThis.fetch = previous; });
  return calls;
}

test('retries a temporary registry response before using the mirror', async (t) => {
  let attempts = 0;
  const calls = mockFetch(t, (url, options) => {
    if (url.hostname === 'auth.docker.io') return token();
    assert.equal(url.hostname, 'registry-1.docker.io');
    assert.equal(options.redirect, 'manual');
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer test-token');
    return ++attempts === 1 ? response(503) : Response.json({ok:true});
  });
  const result = await serve(manifest);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {ok:true});
  assert.equal(attempts, 2);
  assert.equal(calls.length, 4);
});

test('recovers when both registry and mirror have transient failures', async (t) => {
  let mirrorCalls = 0;
  const calls = mockFetch(t, (url) => {
    if (url.hostname === 'auth.docker.io') return token();
    if (url.hostname === 'registry-1.docker.io') throw new TypeError('network unavailable');
    assert.equal(url.hostname, 'mirror.gcr.io');
    return ++mirrorCalls === 1 ? response(502) : new Response('layer');
  });
  const result = await serve(blob);
  assert.equal(result.status, 200);
  assert.equal(await result.text(), 'layer');
  assert.deepEqual(calls.map(c => c.host), [
    'auth.docker.io','registry-1.docker.io','auth.docker.io','registry-1.docker.io',
    'mirror.gcr.io','mirror.gcr.io',
  ]);
});

test('bounds attempts when both endpoints stay unavailable', async (t) => {
  const calls = mockFetch(t, (url) =>
    url.hostname === 'auth.docker.io' ? token() : response(504));
  assert.equal((await serve(manifest)).status, 502);
  assert.equal(calls.filter(c => c.host === 'registry-1.docker.io').length, 2);
  assert.equal(calls.filter(c => c.host === 'mirror.gcr.io').length, 2);
});

for (const status of [401, 404, 501]) {
  test('does not retry permanent HTTP ' + status, async (t) => {
    const calls = mockFetch(t, (url) =>
      url.hostname === 'auth.docker.io' ? token() : response(status));
    assert.equal((await serve(manifest)).status, status === 401 || status === 404 ? 404 : 502);
    assert.deepEqual(calls.map(c => c.host), ['auth.docker.io','registry-1.docker.io']);
  });
}

for (const status of [403, 429]) {
  test('falls back to the mirror after primary HTTP ' + status + ' without retrying it', async (t) => {
    const calls = mockFetch(t, (url) => {
      if (url.hostname === 'auth.docker.io') return token();
      if (url.hostname === 'registry-1.docker.io') return response(status, {'retry-after':'120'});
      assert.equal(url.hostname, 'mirror.gcr.io');
      return new Response('mirror');
    });
    const result = await serve(manifest);
    assert.equal(result.status, 200);
    assert.equal(await result.text(), 'mirror');
    assert.deepEqual(calls.map(c => c.host),
      ['auth.docker.io','registry-1.docker.io','mirror.gcr.io']);
  });
}

test('preserves the primary rate limit when the mirror is exhausted', async (t) => {
  const calls = mockFetch(t, (url) => {
    if (url.hostname === 'auth.docker.io') return token();
    if (url.hostname === 'registry-1.docker.io')
      return response(429, {'retry-after':'120','ratelimit-remaining':'0'});
    return response(503);
  });
  const result = await serve(manifest);
  assert.equal(result.status, 429);
  assert.equal(result.headers.get('retry-after'), '120');
  assert.equal(result.headers.get('ratelimit-remaining'), '0');
  assert.deepEqual(calls.map(c => c.host),
    ['auth.docker.io','registry-1.docker.io','mirror.gcr.io','mirror.gcr.io']);
});

test('preserves the primary rate limit after a permanent mirror failure', async (t) => {
  const calls = mockFetch(t, (url) => {
    if (url.hostname === 'auth.docker.io') return token();
    if (url.hostname === 'registry-1.docker.io') return response(429, {'retry-after':'60'});
    return response(404);
  });
  const result = await serve(manifest);
  assert.equal(result.status, 429);
  assert.equal(result.headers.get('retry-after'), '60');
  assert.equal(calls.length, 3);
});

test('rejects an unapproved redirect without retry or following it', async (t) => {
  const calls = mockFetch(t, (url) => url.hostname === 'auth.docker.io' ? token() :
    response(307, {location:'https://unapproved.example/layer'}));
  assert.equal((await serve(blob)).status, 502);
  assert.deepEqual(calls.map(c => c.host), ['auth.docker.io','registry-1.docker.io']);
});

test('does not retry a body after streaming starts', async (t) => {
  let streamController;
  const body = new ReadableStream({
    start(controller) { streamController = controller; controller.enqueue(Uint8Array.of(1)); },
  });
  const calls = mockFetch(t, (url) => {
    if (url.hostname === 'auth.docker.io') return token();
    if (url.hostname === 'registry-1.docker.io')
      return response(307, {location:'https://production.cloudflare.docker.com/layer'});
    assert.equal(url.hostname, 'production.cloudflare.docker.com');
    return new Response(body);
  });
  const result = await serve(blob);
  const reader = result.body.getReader();
  assert.deepEqual((await reader.read()).value, Uint8Array.of(1));
  streamController.error(new Error('stream disconnected'));
  await assert.rejects(reader.read(), /stream disconnected/);
  assert.equal(calls.length, 3);
});

test('rejects oversized bodies without retrying', async (t) => {
  const calls = mockFetch(t, (url) => url.hostname === 'auth.docker.io' ? token() :
    response(200, {'content-length':String(128 * 1024 * 1024 + 1)}));
  assert.equal((await serve(blob)).status, 413);
  assert.equal(calls.length, 2);
});

test('does not retry malformed token responses', async (t) => {
  const calls = mockFetch(t, () => new Response('{invalid json'));
  assert.equal((await serve(manifest)).status, 502);
  assert.equal(calls.length, 1);
});
