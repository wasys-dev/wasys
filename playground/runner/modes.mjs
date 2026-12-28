// SPDX-License-Identifier: MIT
import { readFile, writeFile } from 'node:fs/promises';
const variant = process.env.VARIANT;
const path = 'dist/modules/@wasys-dev/unkernel/dist/';
async function change(file, from, to) {
  const contents = await readFile(path + file, 'utf8');
  if (contents.split(from).length !== 2) throw Error(from);
  await writeFile(path + file, contents.replace(from, to));
}
const adapter = 'trackb/snapshot-compiler.mjs';
if (['local','single'].includes(variant)) {
  await change(adapter, '{traceBranches=true}', '{traceBranches=false}');
}
if (variant === 'single') {
  await change(adapter, 'multiblock: true, hoistFastMem: true', 'multiblock: false, hoistFastMem: true');
  await change('core/wasys-backend.js', 'multiblock_enabled: () => 3', 'multiblock_enabled: () => 0');
}
if (variant === 'short') {
  await change(adapter, 'Math.min(64, offset(limit))', 'Math.min(6, offset(limit))');
}
if (variant === 'nochain') {
  await change(adapter, 'tailChaining: true, mem32Table32: true', 'tailChaining: false, mem32Table32: true');
}
console.log('CI profile', variant);
