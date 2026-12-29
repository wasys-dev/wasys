// SPDX-License-Identifier: MIT
// Wire the optional module cache into disposable CI copies of slot_host.
// Slot checks and instantiation still run for every installation.
import {readFile, writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';

const original = '      const compiled = new WebAssembly.Module(bytes);';
const replacement = `      const moduleCache = globalThis.wafexModuleCache;
      let moduleTicket = null;
      if (moduleCache) {
        try { moduleTicket = moduleCache.lookup(bytes); }
        catch { moduleCache.lookupFailed(); }
      }
      const compiled = moduleTicket?.module ??
        (moduleCache ? moduleCache.construct(moduleTicket, bytes) : new WebAssembly.Module(bytes));
      if (moduleTicket?.cacheable) moduleCache.publish(moduleTicket, compiled);`;

for (const arm of ['off', 'session']) {
  const file = `dist/${arm}/@wasys-dev/unkernel/dist/trackb/slot_host.mjs`;
  const source = await readFile(file, 'utf8');
  assert.equal(source.split(original).length, 2, `${file}: expected one module construction`);
  await writeFile(file, source.replace(original, replacement));
}
