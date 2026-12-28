// SPDX-License-Identifier: MIT
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve('dist');
const headers = {};
for (const line of (await readFile('dist/_headers', 'utf8')).split('\n')) {
  if (line === '/') break;
  const pair = line.trim().split(': ');
  if (pair.length === 2) headers[pair[0]] = pair[1];
}
const mime = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.mjs': 'text/javascript',
  '.js': 'text/javascript',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain',
};
export function serve(port = 0, relay) {
  return createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      if (relay && path.startsWith('/api/oci/')) return await relay(req, res);
      const file = resolve(root, '.' + path + (path.endsWith('/') ? 'index.html' : ''));
      if (!file.startsWith(root + sep)) throw Error('Invalid file');
      const data = await readFile(file);
      res.writeHead(200, {
        ...headers,
        'Content-Type': mime[extname(file)] ?? 'application/octet-stream',
      });
      res.end(data);
    } catch {
      res.writeHead(404).end();
    }
  }).listen(port, '127.0.0.1');
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  serve(4173);
  console.log('http://127.0.0.1:4173/');
}
