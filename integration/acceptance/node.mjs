// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {boot} from './boot.mjs';

const [mode, spec, round, runtime] = process.argv.slice(2);
assert(['draft', 'public', 'registry', 'scoped'].includes(mode));
assert(['cold', 'warm'].includes(round));
const base = 'https://github.com/wasys-dev/wasys/releases/download/v0.1.0/';
const requests = [];
const original = globalThis.fetch;
globalThis.fetch = async (url, ...args) => {
  const name = String(url).slice(base.length);
  assert.equal(String(url), base + name);
  assert(['kernel32.wasm', 'compiler.wasm', 'initramfs-alpine-rc.cpio', 'distros.json', 'alpine.ext4'].includes(name));
  requests.push(name);
  if (mode === 'draft') return new Response(readFileSync(resolve(runtime, name)));
  return original(url, ...args);
};
const {fetchDistro} = await import(spec);
const distro = await fetchDistro('alpine');
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
assert.equal(digest(distro), digest(resolve(runtime, 'alpine.ext4')));
assert.equal(requests.includes('alpine.ext4'), round === 'cold');
const result = await boot(spec, distro);
console.log(JSON.stringify({engine: process.version, mode, round, requests, ...result}));
