// SPDX-License-Identifier: MIT
// Run after the paired playground build and after importing the pinned Wafex
// runtime into dist/linked-runtime. Only the disposable off SDK copy is changed.
import {access, copyFile} from 'node:fs/promises';

for (const name of ['snapshot-compiler.mjs', 'snapshot-block.mjs',
  'fastmem-helpers-wasm.mjs', 'linked-block-reuse.mjs', 'linked-guest-pc.mjs'])
  await access('dist/linked-runtime/' + name);
await copyFile('runner/linked-compiler.mjs',
  'dist/off/@wasys-dev/unkernel/dist/trackb/snapshot-compiler.mjs');
