// SPDX-License-Identifier: MIT
import {chromium} from 'playwright-core';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createReadStream, statSync} from 'node:fs';
import {resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const [consumer, runtime, fixture] = process.argv.slice(2);
// Development benchmarks still install the original frozen offline tarball.
const wrapper = fixture === '--offline-legacy' ? 'wasys' : '@wasys-dev/wasys';
const entries = [wrapper + '/unkernel', '@wasys-dev/unkernel'];
const imports = {
  '@wasys-dev/core': '/modules/@wasys-dev/core/dist/index.js',
  '@wasys-dev/unkernel/web': '/modules/@wasys-dev/unkernel/dist/web.mjs',
  '@wasys-dev/unkernel': '/modules/@wasys-dev/unkernel/dist/web.mjs',
  [wrapper + '/unkernel']: '/modules/' + wrapper + '/unkernel-web.mjs',
};
const assets = new Map([
  ['/x86_64/hybrid/kernel32.wasm', 'kernel32.wasm'],
  ['/x86_64/initramfs-alpine-rc.cpio', 'initramfs-alpine-rc.cpio'],
  ['/x86_64/wafex/compiler.wasm', 'compiler.wasm'],
  ['/alpine.ext4', 'alpine.ext4'],
]);
const modules = resolve(consumer, 'node_modules');
const server = createServer((req, res) => {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === "/favicon.ico") return res.writeHead(204).end();
  if (path === '/') {
    res.setHeader('Content-Type', 'text/html');
    return res.end('<!doctype html><script type="importmap">' + JSON.stringify({imports}) + '</script>');
  }
  let file;
  if (path === '/boot.mjs') file = fileURLToPath(new URL('./boot.mjs', import.meta.url));
  if (assets.has(path)) file = resolve(runtime, assets.get(path));
  if (path.startsWith('/modules/') && /\.m?js$/.test(path)) {
    const target = resolve(modules, path.slice('/modules/'.length));
    if (target.startsWith(modules + sep)) file = target;
  }
  if (!file) return res.writeHead(404).end();
  try {
    const {size} = statSync(file);
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = Number(range?.[1] || 0);
    const end = Math.min(Number(range?.[2] || size - 1), size - 1);
    if (start > end) return res.writeHead(416).end();
    res.setHeader('Content-Type', file.endsWith('.wasm') ? 'application/wasm' :
      assets.has(path) ? 'application/octet-stream' : 'text/javascript');
    res.setHeader('Content-Length', end - start + 1);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('ETag', '"runtime-' + size + '"');
    if (range) {
      res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
      res.statusCode = 206;
    }
    if (req.method === 'HEAD') return res.end();
    createReadStream(file, {start, end}).pipe(res);
  } catch {
    res.writeHead(404).end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const browser = await chromium.launch({channel: 'chrome', headless: true});
  try {
    for (let round = 1; round <= 2; round++) {
      const page = await browser.newPage();
      page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text()); });
      await page.goto('http://127.0.0.1:' + server.address().port + '/');
      for (const spec of entries) {
        const result = await page.evaluate(async ({name, hybrid}) => {
          const {boot} = await import('/boot.mjs');
          const pair = hybrid ? {
            mode:'hybrid',
            kernel: await WebAssembly.compileStreaming(fetch('/x86_64/hybrid/kernel32.wasm')),
            compiler: await WebAssembly.compileStreaming(fetch('/x86_64/wafex/compiler.wasm')),
          } : undefined;
          return boot(name, location.origin + '/alpine.ext4', {baseUrl: location.origin + '/'}, pair);
        }, {name:spec, hybrid:process.env.PAIR_CHROME === '1'});
        console.log(JSON.stringify({engine: 'Chrome ' + browser.version(), round, ...result}));
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  server.close();
}
