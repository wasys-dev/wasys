// SPDX-License-Identifier: MIT
// CI only. Patch disposable dist output after the ordinary playground build.
import {readFile, writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {join} from 'node:path';

function once(src, before, after) {
  assert.equal(src.split(before).length, 2, 'Expected one staging anchor: ' + before);
  return src.replace(before, after);
}
const files = new Map();
// CI checks out only the pinned policy runtime as install-policy.
for (const name of ['bounded-module-reuse.mjs', 'same-bytes.mjs']) {
  files.set(name, await readFile(join('../install-policy/runtime', name), 'utf8'));
}
// Experimental budget to retain a full Python startup scan across launches.
// This only affects the disposable CI copy, never the SDK or release builds.
let policy=files.get('bounded-module-reuse.mjs');
policy=once(policy,'const HARD_MAX_ENTRIES = 2048;', 'const HARD_MAX_ENTRIES = 32768;');
policy=once(policy,'const HARD_MAX_BYTES = 8 * 1024 * 1024;', 'const HARD_MAX_BYTES = 64 * 1024 * 1024;');
files.set('bounded-module-reuse.mjs',policy);
files.set('bounded-module-reuse.mjs', once(files.get('bounded-module-reuse.mjs'),
  "'./same-bytes.mjs'", "'./ci-install-same-bytes.mjs'"));

const prelude = String.raw`
// CI only: this cache belongs to one slot host, with one fixed set of
// instantiation options. Only compiled Modules are retained; every install
// still instantiates and checks the original bindings and table.
import {createBoundedModuleReuse} from './ci-install-bounded-module-reuse.mjs';

function ciCreateInstallReuse() {
  let cache = createBoundedModuleReuse(), finalStats = null;
  let attempts = 0, instances = 0, installs = 0, publishFailures = 0;
  function lookup(bytes) {
    if (!cache) return null;
    try { return cache.lookup(bytes); }
    catch { cache.lookupFailed(); return null; }
  }
  function construct(ticket, bytes) {
    return cache ? cache.construct(ticket, bytes) : new WebAssembly.Module(bytes);
  }
  function installed(ticket, mod) {
    ++installs;
    if (!cache || !ticket?.cacheable || !ticket.bytes || ticket.module) return;
    // Publication is an optimization; it must not fail a successful install.
    try { cache.publish(ticket, mod); }
    catch { ++publishFailures; }
  }
  function clear() {
    if (!cache) return;
    cache.clear();
    finalStats = cache.snapshot();
    cache = null;
  }
  function snapshot() {
    const s = cache ? cache.snapshot() : finalStats;
    return {...s, enabled: true, closed: cache === null,
      moduleHits: s.hits, moduleConstructs: s.constructs,
      moduleEntries: s.entries, moduleBytes: s.bytes,
      instanceAttempts: attempts, instances, instanceReuses: 0,
      installs, publishFailures};
  }
  return {lookup, construct, installed, clear, snapshot,
    instanceAttempt() { ++attempts; },
    instanceCreated() { ++instances; }};
}
`;

for (const arm of ['off']) {
  const dir = 'dist/' + arm + '/@wasys-dev/unkernel/dist/trackb/';
  const path = dir + 'slot_host.mjs';
  let src = await readFile(path, 'utf8');
  src = once(src,
    '  let installs = 0, releases = 0, rejects = 0, freeRejects = 0, freeIdempotent = 0;',
    '  let installs = 0, releases = 0, rejects = 0, freeRejects = 0, freeIdempotent = 0;\n' +
    '  const installReuse = globalThis.useInstallReuse === true && fastInstantiate &&\n' +
    "    typeof createMemoryBlockInstantiator === 'function' ? ciCreateInstallReuse() : null;\n" +
    '  if (globalThis.useInstallReuse === true)\n' +
    '    globalThis.readInstallReuse = installReuse ? installReuse.snapshot :\n' +
    "      () => ({enabled: false, reason: 'unbound-instantiator'});");
  src = once(src, '      const compiled = new WebAssembly.Module(bytes);',
    '      const ticket = installReuse?.lookup(bytes);\n' +
    '      const compiled = ticket?.module ?? (installReuse ? installReuse.construct(ticket, bytes) : new WebAssembly.Module(bytes));');
  src = once(src, '      const instance = instantiateBlock(compiled);',
    '      installReuse?.instanceAttempt();\n' +
    '      const instance = instantiateBlock(compiled);\n' +
    '      installReuse?.instanceCreated();');
  src = once(src, '      ++installs;\n      return 0;',
    '      ++installs;\n      installReuse?.installed(ticket, compiled);\n      return 0;');
  src = once(src,
    "        throw Error(\x60residual slot instances at shutdown: \x24{[...live.keys()].join(',')}\x60);",
    "        throw Error(\x60residual slot instances at shutdown: \x24{[...live.keys()].join(',')}\x60);\n" +
    '      installReuse?.clear();');
  for (const [name, contents] of files)
    await writeFile(dir + 'ci-install-' + name, contents);
  await writeFile(path, prelude + '\n' + src);
}
