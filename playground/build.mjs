// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const root = 'dist/v0.1.0/';
const release = 'https://github.com/wasys-dev/wasys/releases/download/v0.1.0/';
const manifest = await readFile('../integration/runtime.sha256', 'utf8');
const hashes = new Map(
  manifest
    .trim()
    .split('\n')
    .map((line) => line.split(/\s+/).reverse()),
);
const images = [
  'alpine.ext4',
  'x86_64/hybrid/kernel32.wasm',
  'x86_64/wafex/compiler.wasm',
  'x86_64/initramfs-alpine-rc.cpio',
];

await rm('dist', { recursive: true, force: true });
await cp('public', 'dist', { recursive: true });
for (const path of images) {
  const name = path.split('/').at(-1);
  let data;
  if (process.env.WASYS_RUNTIME) {
    data = await readFile(join(process.env.WASYS_RUNTIME, name));
  } else {
    const res = await fetch(release + name);
    if (!res.ok) throw Error(name + ' HTTP ' + res.status);
    data = Buffer.from(await res.arrayBuffer());
  }
  if (createHash('sha256').update(data).digest('hex') !== hashes.get(name))
    throw Error(name + ' failed SHA-256 verification');
  await mkdir(dirname(root + path), { recursive: true });
  await writeFile(root + path, data);
}
await writeFile('dist/disk.mjs', 'export default "' + hashes.get('alpine.ext4') + '";\n');

// Native module workers have no import map. Resolve the SDK package specifiers
// at build time, retaining relative imports and import.meta.url for lazy modules.
async function copyModule(path, sourceRoot = 'node_modules', targetRoot = 'dist/modules') {
  const source = await readFile(join(sourceRoot, path), 'utf8');
  const result = source
    .replaceAll('"@wasys-dev/core"', '"/modules/@wasys-dev/core/dist/index.js"')
    .replaceAll('"@wasys-dev/unkernel/web"', '"/modules/@wasys-dev/unkernel/dist/web.mjs"');
  const output = join(targetRoot, path);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, result);
}
await copyModule('@wasys-dev/wasys/unkernel-web.mjs');
if (process.env.OCI_RUNTIME_PAIRS === '1') {
  const folder = '@wasys-dev/unkernel/dist';
  for (const arm of ['off', 'session']) {
    const source = '../baseline/' + arm;
    for (const file of await readdir(join(source, folder), { recursive: true })) {
      if (/\.m?js$/.test(file)) await copyModule(join(folder, file), source, 'dist/' + arm);
    }
  }
  await cp('runner/runtime-pair.mjs', 'dist/run/runtime-pair.mjs');
}
for (const folder of ['@wasys-dev/unkernel/dist', '@wasys-dev/core/dist']) {
  for (const file of await readdir('node_modules/' + folder, { recursive: true })) {
    if (/\.m?js$/.test(file)) await copyModule(join(folder, file));
  }
}
for (const [path, target] of [
  ['@xterm/xterm/lib/xterm.mjs', 'xterm.mjs'],
  ['@xterm/addon-fit/lib/addon-fit.mjs', 'fit.mjs'],
  ['@xterm/xterm/css/xterm.css', 'xterm.css'],
  ['@fontsource-variable/space-grotesk/files/space-grotesk-latin-wght-normal.woff2', 'space.woff2'],
  ['@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2', 'plex.woff2'],
])
  await cp('node_modules/' + path, 'dist/' + target);

const packages = Object.keys(JSON.parse(await readFile('package.json')).dependencies);
let notices = await readFile('../LICENSE', 'utf8');
for (const pkg of [...packages, '@wasys-dev/core', '@wasys-dev/unkernel']) {
  const file = pkg === '@wasys-dev/unkernel' ? 'LICENSE-MIT' : 'LICENSE';
  notices += '\n\n' + pkg + '\n' + (await readFile(join('node_modules', pkg, file), 'utf8'));
}
await writeFile('dist/licenses.txt', notices);
await import('./runner/build.mjs');
