// SPDX-License-Identifier: MIT
// SDK adapter for the isolated Linux experiment Worker. Both arms use the
// identical pinned Wafex compiler; only the linked cache option differs.
import {createSnapshotCompilerAsync as createWafexSnapshotCompiler} from '/linked-runtime/snapshot-compiler.mjs';
export {createSnapshotImports} from '/linked-runtime/snapshot-compiler.mjs';

export async function createSnapshotCompiler(module, options) {
  if (typeof DedicatedWorkerGlobalScope !== 'function' ||
      !(globalThis instanceof DedicatedWorkerGlobalScope) || !globalThis.linkedExperiment)
    throw Error('Linked compiler requires the isolated Linux experiment Worker');
  if (!options || options.dispatch !== true || options.memoryProvider !== 'external' ||
      options.externalProfile !== 'general' || options.compat32 === true ||
      options.mem32Table32 !== true || options.multiblock !== true ||
      options.hoistFastMem !== true || options.inlineTlb !== false ||
      options.tailChaining !== true || globalThis.useFrontendReuse === true)
    throw Error('Unexpected Linux compiler options');
  const enabled = globalThis.useLinkedBlockReuse === true;
  const compiler = await createWafexSnapshotCompiler(module, {
    ...options, linkedBlockReuse:enabled, collectMarkers:false,
  });
  if (enabled ? !compiler.linkedReuseStats : compiler.linkedReuseStats !== null)
    throw Error('Linked compiler configuration was not applied');
  globalThis.readLinkedBlockStats=() => compiler.linkedReuseStats;
  const close=compiler.close;
  let closed=false;
  compiler.close=() => {
    if (closed) return;
    try {
      close.call(compiler);
    } finally {
      closed=true;
      const linked=compiler.linkedReuseStats;
      // Keep only the final counters after closing the compiler.
      globalThis.readLinkedBlockStats=() => linked;
    }
  };
  return compiler;
}
// The pinned SDK awaits createSnapshotCompiler; older SDKs use this spelling.
export const createSnapshotCompilerAsync=createSnapshotCompiler;
