// SPDX-License-Identifier: MIT
// Wire the pinned Wafex frontend reuse control into disposable SDK copies.
import { readFile, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

for (const arm of ['off', 'session']) {
  const file = `dist/${arm}/@wasys-dev/unkernel/dist/trackb/snapshot-compiler.mjs`;
  let src = await readFile(file, 'utf8');
  function replace(before, after) {
    assert.equal(src.split(before).length, 2, `${arm}: ${before}`);
    src = src.replace(before, after);
  }

  // The frontend-only Z3 compiler does not include the separate Pre-RA CI
  // exports. Keep the normal checks for hybrid, standard, and partial exports.
  replace('  const readPreRAColdStats = configurePreRACi(e);', `
  const noPreRA=typeof e.WafexPreRAColdControl==='undefined' &&
    typeof e.WafexPreRAColdStats==='undefined';
  const readPreRAColdStats=globalThis.frontendJitOnly===true && noPreRA
    ? null : configurePreRACi(e);`);
  replace('      return readPreRAColdStats();', '      return readPreRAColdStats?.() ?? null;');

  // Report the failing JIT request before the compiler is discarded. Logging
  // must never replace the original exception, even if the console fails.
  replace('      } catch (err) {\n        if (inWasm || err instanceof WebAssembly.RuntimeError) {', `      } catch (err) {
        if (globalThis.frontendJitOnly===true) {
          try {
            console.error('[frontend compile failure] ' + JSON.stringify({
              pc:'0x'+address.toString(16), size:snapshot.byteLength, limit,
              markers:{capture:captureMarkers, count:markerCountTotal, callbacks:markerCallbacks,
                batchExpected:markerBatchExpected, batchReceived:markerBatchReceived, first:markers?.[0] ?? null},
              stack:String(err?.stack ?? err).slice(0,4096),
            }));
          } catch { /* Preserve the original compiler error. */ }
        }
        if (inWasm || err instanceof WebAssembly.RuntimeError) {`);

  // Wafex 9a1e9b97: WAFEX_SNAPSHOT_FLAG_FRONTEND_REUSE and
  // WafexFrontendReuseControl are available only in the reuse compiler.
  replace("  const markerBatchProtocol=typeof e.WafexCompileSnapshot==='function' &&", `
  const WAFEX_SNAPSHOT_FLAG_FRONTEND_REUSE=0x04000000;
  let wantFrontendReuse=false, frontendConfigured=false, frontendFinal;
  function frontendControl(op, arg0=0n, arg1=0) {
    assert(typeof e.WafexFrontendReuseControl==='function',
      'frontend reuse unavailable: use the pinned reuse compiler');
    return e.WafexFrontendReuseControl(op, arg0, arg1);
  }
  function configureFrontendReuse() {
    if (frontendConfigured) return;
    assert.equal(frontendControl(0, 1n, 4096), 1n, 'frontend reuse configuration failed');
    assert.equal(frontendControl(2, 0n, globalThis.verifyFrontendReuse ? 1 : 0), 1n, 'frontend reuse flags failed');
    assert.equal(frontendControl(10, 0n, 1), 1n, 'frontend syscall rebind configuration failed');
    frontendConfigured=true;
  }
  if (globalThis.useFrontendReuse===true) configureFrontendReuse();
  const readFrontendReuse=() => {
    if (frontendFinal) return frontendFinal;
    const names=['lookups','hits','misses','skipped','decodes','recorded','record_rejects',
      'size','evictions','verify_exact','verify_mismatch','imported','import_failed',
      'wire_bytes','inv_ok','p2_skips','verify_p2_aborts','status5_aborts','p1_hits','p2_hits','p2_recorded','p2_peek_hits'];
    const stats={configured:frontendConfigured};
    names.forEach((name, i) => { stats[name]=Number(frontendControl(1, 0n, i)); });
    const rej={};
    for (let i=0; i<32; ++i) {
      const n=Number(frontendControl(9, 0n, i));
      if (n) rej['r'+i]=n;
    }
    stats.rej=rej;
    return stats;
  };
  globalThis.readFrontendReuse=readFrontendReuse;
  const markerBatchProtocol=typeof e.WafexCompileSnapshot==='function' &&`);

  // The request callback serves both the initial compile and a staged page 2.
  replace('          (!trackOperations?0x8000:0) | (wantBranchPage?0x01000000:0);',
    '          (!trackOperations?0x8000:0) | (wantBranchPage?0x01000000:0) |\n' +
    '          (wantFrontendReuse?WAFEX_SNAPSHOT_FLAG_FRONTEND_REUSE:0);');
  replace('      pc=address; input=snapshot; count=limit; pages=memoryPages;', `
      wantFrontendReuse=globalThis.useFrontendReuse===true && dispatch && hasMemory && !coldTrial;
      if (wantFrontendReuse) configureFrontendReuse();
      pc=address; input=snapshot; count=limit; pages=memoryPages;`);
  replace('        wantBranchPage=false;', '        wantBranchPage=false;\n        wantFrontendReuse=false;');
  // A restored IR body bypasses the decoder. Require a fresh hit for this
  // synchronous request, never a previous hit or merely the feature flag.
  replace('      let inWasm = true;', `
      const hitsBefore=wantFrontendReuse ? frontendControl(1,0n,1) : null;
      let inWasm = true;`);
  replace('        assert(result && result.telemetry.reads>0);', `
        assert(result && (result.telemetry.reads>0 ||
          (result.telemetry.reads===0 && wantFrontendReuse &&
           frontendControl(1,0n,1)===hitsBefore+1n)), 'no decode or confirmed frontend hit');`);
  replace('        e.WafexCloseCompiler();', `
        if (typeof e.WafexFrontendReuseControl==='function') frontendFinal=readFrontendReuse();
        e.WafexCloseCompiler();`);
  await writeFile(file, src);
}
