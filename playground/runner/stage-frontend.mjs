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

  // One diagnostic per loaded SDK module, even if a compiler is recreated.
  src='let frontendFailureReported=false;\n'+src;

  // The standalone compiler's libc owns the linear break. memory.grow
  // alone doesn't advance it. Claim a mapping before FEX writes to it.
  replace('  const mappings = new Map();', `
  const mappings = new Map();
  let reservedMaps=0, reservedBytes=0;
  function reserveCompilerMap(length) {
    const begin=memory.buffer.byteLength;
    const end=begin+Math.ceil(length/65536)*65536;
    assert(Number.isSafeInteger(end));
    assert.equal(typeof e.__wasm_brk_update,'function','missing SDK break export');
    assert.equal(e.__wasm_brk_update(_cptr(end)),_cptr(end),'cannot reserve compiler mapping');
    assert(memory.buffer.byteLength>=end);
    if (!reservedMaps++) console.log('[compiler heap] claimed first map '+begin+'..'+end);
    reservedBytes+=end-begin;
    return _cptr(begin);
  }`);
  replace('const p=_cptr(Number(memory.grow(compilerMem32?Math.ceil(b/65536):BigInt(Math.ceil(b/65536))))*65536);',
    'const p=reserveCompilerMap(b);');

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
        if (globalThis.frontendJitOnly===true && !frontendFailureReported) {
          frontendFailureReported=true;
          let stats=frontendLastStats, statsFresh=false;
          try { stats=readFrontendReuse(); statsFresh=true; } catch { /* Use the last readable sample. */ }
          try {
            const telemetry=result?.telemetry;
            console.error('[frontend compile failure] ' + JSON.stringify({
              pc:'0x'+address.toString(16), size:snapshot.byteLength, limit,
              flags:{request:frontendRequestMode, reuse:wantFrontendReuse, dispatch, hasMemory,
                tail:wantTailChain, mem32:wantMem32, hoist:wantHoistFastMem, elide:wantElideBudget,
                multiblock:wantMultiblock, inlineTlb:wantInlineTlb, compat32:wantCompat32, branchPage:wantBranchPage},
              markers:{capture:captureMarkers, count:markerCountTotal, callbacks:markerCallbacks,
                batchExpected:markerBatchExpected, batchReceived:markerBatchReceived, first:markers?.[0] ?? null},
              memoryBytes:memory.buffer.byteLength, reservedMaps, reservedBytes, stats, statsFresh,
              result:result ? {bytes:result.block?.byteLength ?? 0, decoded:telemetry?.decoded,
                blocks:telemetry?.blocks, ops:telemetry?.ops, reads:telemetry?.reads} : null,
              guestHex:globalThis.frontendPublicPythonImage===true
                ? Array.from(snapshot.subarray(0,32), b=>b.toString(16).padStart(2,'0')).join('') : undefined,
              stack:String(err?.stack ?? err).slice(0,1200),
            }));
          } catch { /* Preserve the original compiler error. */ }
        }
        if (inWasm || err instanceof WebAssembly.RuntimeError) {`);

  // Wafex 9a1e9b97: WAFEX_SNAPSHOT_FLAG_FRONTEND_REUSE and
  // WafexFrontendReuseControl are available only in the reuse compiler.
  replace("  const markerBatchProtocol=typeof e.WafexCompileSnapshot==='function' &&", `
  const WAFEX_SNAPSHOT_FLAG_FRONTEND_REUSE=0x04000000;
  let wantFrontendReuse=false, frontendConfigured=false, frontendFinal, frontendLastStats=null, frontendRequestMode=null;
  function frontendControl(op, arg0=0n, arg1=0) {
    assert(typeof e.WafexFrontendReuseControl==='function',
      'frontend reuse unavailable: use the pinned reuse compiler');
    return e.WafexFrontendReuseControl(op, arg0, arg1);
  }
  function configureFrontendReuse(flags=globalThis.verifyFrontendReuse ? 1 : 0) {
    if (frontendConfigured) return;
    assert.equal(frontendControl(0, 1n, 16384), 1n, 'frontend reuse configuration failed');
    assert.equal(frontendControl(2, 0n, flags), 1n, 'frontend reuse flags failed');
    assert.equal(frontendControl(10, 0n, 1), 1n, 'frontend syscall rebind configuration failed');
    assert.equal(frontendControl(11,0n,globalThis.templateMode),1n,'template mode');
    frontendConfigured=true;
  }
  if (globalThis.useFrontendReuse===true) configureFrontendReuse();
  const readFrontendReuse=() => {
    if (frontendFinal) return frontendFinal;
    const names=['lookups','hits','misses','skipped','decodes','recorded','record_rejects',
      'size','evictions','verify_exact','verify_mismatch','imported','import_failed',
      'wire_bytes','inv_ok','p2_skips','verify_p2_aborts','status5_aborts','p1_hits','p2_hits','p2_recorded','p2_peek_hits',
      'templateHits','templateMisses','templateRecorded','templateDeclines','saved',
      'templateExact','templateMismatch','templateEvictions'];
    const stats={configured:frontendConfigured,reservedMaps,reservedBytes};
    names.forEach((name, i) => { stats[name]=Number(frontendControl(1, 0n, i)); });
    const rej={};
    for (let i=0; i<32; ++i) {
      const n=Number(frontendControl(9, 0n, i));
      if (n) rej['r'+i]=n;
    }
    stats.rej=rej;
    frontendLastStats=stats;
    return stats;
  };
  globalThis.readFrontendReuse=readFrontendReuse;
  // Start from an empty session after the shell sample. Flag 4 records
  // without lookup; flag 2 below later permits lookup without recording.
  globalThis.startFrontendRecording=()=> {
    assert(!frontendConfigured && !busy && !closed && globalThis.useFrontendReuse!==true,
      'frontend recording must start once at the shell boundary');
    configureFrontendReuse(4);
    globalThis.useFrontendReuse=true;
  };
  globalThis.freezeFrontendWrites=()=> {
    assert(frontendConfigured && !busy && !closed);
    assert.equal(frontendControl(2,0n,2),1n,'freeze frontend writes');
  };
  const markerBatchProtocol=typeof e.WafexCompileSnapshot==='function' &&`);

  // The request callback serves both the initial compile and a staged page 2.
  replace('          (!trackOperations?0x8000:0) | (wantBranchPage?0x01000000:0);',
    '          (!trackOperations?0x8000:0) | (wantBranchPage?0x01000000:0) |\n' +
    '          (wantFrontendReuse?WAFEX_SNAPSHOT_FLAG_FRONTEND_REUSE:0);');
  replace('        [count,pages,input.length,mode].forEach',
    '        frontendRequestMode=mode;\n        [count,pages,input.length,mode].forEach');
  replace('      pc=address; input=snapshot; count=limit; pages=memoryPages;', `
      wantFrontendReuse=globalThis.useFrontendReuse===true && dispatch && hasMemory && !coldTrial;
      if (wantFrontendReuse) configureFrontendReuse();
      pc=address; input=snapshot; count=limit; pages=memoryPages;`);
  replace('        wantBranchPage=false;', '        wantBranchPage=false;\n        wantFrontendReuse=false;');
  // A restored IR body bypasses the decoder. Require a fresh hit for this
  // synchronous request, never a previous hit or merely the feature flag.
  replace('      let inWasm = true;', `
      const hitsBefore=wantFrontendReuse ? frontendControl(1,0n,1)+frontendControl(1,0n,26) : null;
      frontendRequestMode=null;
      let inWasm = true;`);
  replace('        assert(result && result.telemetry.reads>0);', `
        assert(result && (result.telemetry.reads>0 ||
          (result.telemetry.reads===0 && wantFrontendReuse &&
           frontendControl(1,0n,1)+frontendControl(1,0n,26)===hitsBefore+1n)), 'no decode or confirmed frontend hit');`);
  replace('        e.WafexCloseCompiler();', `
        if (typeof e.WafexFrontendReuseControl==='function') frontendFinal=readFrontendReuse();
        e.WafexCloseCompiler();`);
  await writeFile(file, src);
}
