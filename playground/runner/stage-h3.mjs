// SPDX-License-Identifier: MIT
// Run after the paired build, with the pinned 7300bcd4 SDK in dist/off.
// Only disposable SDK files are changed. The matching H3 compiler and kernel
// must be imported by CI from the pinned d4f5e05c/e82aec9a artifacts first.
import {copyFile, readFile, writeFile} from 'node:fs/promises';
import {strict as assert} from 'node:assert';

const dir='dist/off/@wasys-dev/unkernel/dist/trackb/';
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
snapshot=replace(snapshot,'    getLastDecodedBytes() {',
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
await writeFile(dir+'snapshot-compiler.mjs',snapshot);
await writeFile(dir+'execution.mjs',execution);
