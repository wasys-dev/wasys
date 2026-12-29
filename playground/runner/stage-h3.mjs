// SPDX-License-Identifier: MIT
// Run after the paired build, with the pinned 7300bcd4 SDK in dist/off.
// Only disposable SDK files are changed. The matching H3 compiler and kernel
// must be imported by CI from the pinned d4f5e05c/e82aec9a artifacts first.
import {access, copyFile, readFile, writeFile} from 'node:fs/promises';
import {strict as assert} from 'node:assert';

const dir='dist/off/@wasys-dev/unkernel/dist/trackb/';
// Reuse the pinned SDK's own MIT memo implementation and byte comparator.
await access(dir+'cir-memo.mjs');
await access(dir+'same-bytes.mjs');
let execution=await readFile(dir+'execution.mjs','utf8');
let snapshot=await readFile(dir+'snapshot-compiler.mjs','utf8');
const cir=await readFile(dir+'cir-bridge.mjs','utf8');
assert.ok(cir.includes('export function readCirExecStats('),'unexpected CIR bridge');
function replace(src, before, after) {
  assert.equal(src.split(before).length,2,'missing or ambiguous SDK anchor: '+before);
  return src.replace(before,after);
}
// Keep the SDK's default Pre-RA mode OFF. H3 enables it at the same first
// cold request as Node, through the native control rather than a global mode.
assert.ok(snapshot.includes('const PRE_RA_CI_MODE = 0;'),'unexpected Pre-RA SDK mode');
snapshot=replace(snapshot,"  'reuseStores', 'reuseHits', 'reuseRejects', 'reuseInvalidations',",
  "  'reuseStores', 'reuseHits', 'reuseRejects', 'reuseInvalidations', 'producerSkippedIneligible', 'lowerCalls',");
snapshot=replace(snapshot,'    const result = {mode:PRE_RA_CI_MODE};',
  '    const result = {mode:Number(control(0, 0n))};');
snapshot=replace(snapshot,'  // Slots 0..7 are the public experimental contract. Do not probe other slots.',
  '  // Pinned d4f5e05c exports slots 0..9, including lower-call counters.');
// SDK 7300bcd4 predates the H3 non-probe tail-chain trial. Keep probe,
// multiblock and branch-page restrictions; SB3 needs only a chained,
// single-block non-probe trial. Match the pinned Wafex exporter below.
snapshot=replace(snapshot,
  '!callCompat32 && !tailChaining && !callMultiblock && !callBranchPage,',
  '!callCompat32 && !callMultiblock && !callBranchPage && (!coldProbe || !tailChaining),');
snapshot=replace(snapshot,
  `        if (coldTrial && status===6) {
          assert(result && result.telemetry.reads>0 && result.telemetry.ops>0 &&
            markerCountTotal===result.telemetry.decoded && markerCountTotal>0 &&
            markerCountTotal<=count && result.block.length >= 4 && new DataView(result.block.buffer, result.block.byteOffset).getUint32(0) === 0x43495233);
          return {coldIR:result.block,telemetry:{...result.telemetry,markers,
            compilerLinearBytes:memory.buffer.byteLength,request:++requests}};
        }
`,
  `        if (coldTrial && status===6) {
          // Match the pinned Wafex H3 exporter: CIR3 or CIR4, with the
          // complete decoded count and marker checks retained.
          assert(result && result.telemetry.reads>0 && result.telemetry.ops>0 &&
            (wantMultiblock || markerCountTotal===result.telemetry.decoded) &&
            result.telemetry.decoded>0 && result.telemetry.decoded<=count && result.block.length>=4);
          const magic=new DataView(result.block.buffer,result.block.byteOffset,4).getUint32(0);
          assert(magic===0x43495233 || magic===0x43495234, 'invalid cold IR magic');
          return {coldIR:result.block,telemetry:{...result.telemetry,markers,
            compilerLinearBytes:memory.buffer.byteLength,request:++requests}};
        }
`);
snapshot=replace(snapshot, 'return {block,telemetry:result.telemetry};',
  'return {block,telemetry:result.telemetry,\n'+
  '          ...(coldTrial && coldDecline ? {coldDeclined:true, ...coldDecline} : {})};');
snapshot=replace(snapshot,'    getLastDecodedBytes() {',
  `    earlyPrefixCount() {
      assert(!closed && !busy);
      return Number(e.WafexPreRAColdStats(140));
    },
    postRaReason() {
      assert(!closed && !busy);
      const part = base => {
        let s = '';
        for (let n=0;n<6;n++) {
          let v=e.WafexPreRAColdStats(base+n);
          for(let i=0;i<8;i++) {
            const x=Number(v&255n);
            if(!x) return s;
            s+=String.fromCharCode(x);
            v>>=8n;
          }
        }
        return s;
      };
      const reason=part(128);
      return reason ? reason+':'+part(134) : '';
    },
`+
  '    coldMask() { assert(!closed && !busy); return Number(e.WafexPreRAColdStats(10)); },\n'+
  '    coldProof() {\n'+
  '      assert(!closed && !busy);\n'+
  '      const stat = i => e.WafexPreRAColdStats(i);\n'+
  '      const mask = Number(stat(11)), count = Number(stat(12));\n'+
  '      assert([0,1,5,7].includes(mask) && Number.isSafeInteger(count) && count>=0 && count<=16 && (mask!==0 || count===0));\n'+
  '      const fixups = [];\n'+
  '      for (let i=0; i<count; ++i) {\n'+
  '        const packed = stat(13+i);\n'+
  '        fixups.push({offset:Number(packed & 0xffffffffn),width:Number(packed >> 32n)});\n'+
  '      }\n'+
  '      return {mask,fixups};\n'+
  '    },\n'+
  '    preRAColdControl(op, arg=0n) {\n'+
  "      assert(!closed && !busy && typeof e.WafexPreRAColdControl==='function');\n"+
  '      return e.WafexPreRAColdControl(op >>> 0, BigInt(arg));\n'+
  '    },\n    getLastDecodedBytes() {');
execution=replace(execution,"import {createColdBridge, readCirExecStats} from './cir-bridge.mjs';",
  "import {createColdBridge, readCirExecStats} from './cir-bridge.mjs';\nimport {createH3Execution} from './h3-bridge.mjs';");
execution=replace(execution,'export function createExecution(mode, compiler, createImports, memory, kernelExports) {',
  'export function createExecution(mode, compiler, createImports, memory, kernelExports) {\n'+
  "  if (Object.hasOwn(globalThis,'h3Config'))\n"+
  '    return createH3Execution(mode,compiler,createImports,memory,kernelExports,globalThis.h3Config);');
await copyFile(new URL('./h3-bridge.mjs',import.meta.url),dir+'h3-bridge.mjs');
await copyFile(new URL('./h3-portable.mjs',import.meta.url),dir+'h3-portable.mjs');
await writeFile(dir+'snapshot-compiler.mjs',snapshot);
await writeFile(dir+'execution.mjs',execution);
await copyFile(new URL('./h3-jit-memo.mjs',import.meta.url),dir+'h3-jit-memo.mjs');
// Use the production host files unmodified. Only the experimental Worker
// shim configures the opt-in and reads diagnostics for this CI workload.
await copyFile('../wf-host/runtime/snapshot-block.mjs',dir+'snapshot-block.mjs');
await copyFile('../wf-host/runtime/fastmem-helpers-wasm.mjs',dir+'fastmem-helpers-wasm.mjs');
// Disposable CI instrumentation only; no changes in the SDK or fork.
let slot=await readFile('../kw-host/backends/wafex/wasm/slot_host.mjs','utf8');
slot=slot.replaceAll('new WebAssembly.Module(', 'timedModule(');
slot=replace(slot,'const instance = entryPc && entryPc.base !== undefined',
  'const begin = performance.now(); const instance = entryPc && entryPc.base !== undefined');
slot=replace(slot,'if (entryPc) ++entryPcInstances;', 'globalThis.h3Cost.instance+=performance.now()-begin; if (entryPc) ++entryPcInstances;');
await writeFile(dir+'kw-host.mjs',slot+`
function timedModule(bytes) {
  const begin=performance.now();
  try { return new WebAssembly.Module(bytes); }
  finally { globalThis.h3Cost.module+=performance.now()-begin; }
}
`);
await writeFile(dir+'slot_host.mjs',`
export * from './kw-host.mjs';
import {createWafexHostRuntime as start} from './kw-host.mjs';
export async function createWafexHostRuntime(kernel, options) {
  const enabled=!!globalThis.h3PcMode;
  const vm=await start(kernel, {...options,entryPcModules:enabled});
  const install=vm.imports.kw_host_jit_compile, release=vm.imports.kw_host_jit_free;
  vm.imports.kw_host_jit_compile=(...args)=>globalThis.h3Timed('install',install,...args);
  vm.imports.kw_host_jit_free=slot=>globalThis.h3Timed('release',release,slot);
  if (enabled) globalThis.readPcModules=()=>vm.getHost().entryPcStats();
  return vm;
}
`);
