# SPDX-License-Identifier: MIT
"""Instrument only the experiment's standalone Node install, after pin checks."""
import shutil
from pathlib import Path

root = Path("consumer/node_modules/@wasys-dev/unkernel/dist")
assert root.resolve().is_relative_to(Path("consumer").resolve())
backend = root / "core/wasys-backend.js"
shutil.copyfile("integration/perf/cir-bridge.mjs", root / "trackb/cir-bridge.mjs")
for mod in ("linked-memo", "cir-memo", "module-reuse", "decline-memo"):
    shutil.copyfile(f"integration/perf/{mod}.mjs", root / f"trackb/{mod}.mjs")
slot_path = root / "trackb/slot_host.mjs"
slot = slot_path.read_text()
# The freestanding helper is a call counter. Use one monotonic ns clock across
# all measured Node variants, independent of how many blocks were compiled.
assert slot.count("runtime[name] = fn;") == 1
slot = slot.replace("runtime[name] = fn;", """
    runtime[name] = name === 'WafexCycleCounter' ? () => {
      ++globalThis.cirTscReads;
      return process.hrtime.bigint();
    } : fn;""")
slot = "globalThis.cirTscReads = 0;\n" + slot
assert slot.count("const instOpts = general ?") == slot.count("new WebAssembly.Module(bytes)") == 1
slot = slot.replace("new WebAssembly.Module(bytes)",
                    "moduleReuse ? moduleReuse.compile(bytes) : new WebAssembly.Module(bytes)")
slot = slot.replace("const instOpts = general ?", """
  const moduleReuse = ['module', 'both', 'all'].includes(process.env.CIR_MODE) ? createModuleReuse() : null;
  globalThis.moduleReuseStats = () => moduleReuse?.snapshot();
  const instOpts = general ?""")
slot_path.write_text("import {createModuleReuse} from './module-reuse.mjs';\n" + slot)
snapshot = root / "trackb/snapshot-compiler.mjs"
original = snapshot.read_text()
imports = original[original.index("export function createSnapshotImports("):]
trial = Path("development/snapshot-compiler.mjs").read_text()
assert "export function createSnapshotImports(" not in trial
snapshot.write_text(trial + "\n" + imports)
source = backend.read_text()


def patch(old, new):
    global source
    if source.count(old) != 1:
        raise ValueError("unknown SDK template " + old)
    source = source.replace(old, new)


source = """import {createCirTrialCompileBridge, readCirExecStats} from '../trackb/cir-bridge.mjs';
import {createLinkedMemo} from '../trackb/linked-memo.mjs';
import {createCirMemo} from '../trackb/cir-memo.mjs';
import {createDeclineMemo} from '../trackb/decline-memo.mjs';
const variant = process.env.CIR_MODE;
const heat = ['heat','heat-deferred'].includes(variant);
const rememberDeclines = ['reader-hints','hints'].includes(variant);
const expanded = ['expanded','reader-expanded','page-expanded'].includes(variant);
const twoPage = ['page-jit','page-stacked','page-expanded'].includes(variant);
const stacked = expanded || ['stacked','reader-stacked','page-stacked'].includes(variant);
const readOnly = ['reader','reader-deferred','reader-hints','reader-stacked','reader-expanded'].includes(variant);
const promoteAfter = stacked || rememberDeclines || ['deferred','heat-deferred','reader-deferred'].includes(variant) ? 128 : 32;
const refresh = stacked || rememberDeclines || heat || ['refresh','refresh-memo','deferred','reader-deferred'].includes(variant);
if (!refresh && !readOnly && !twoPage && !['linked', 'single', 'cold', 'hybrid', 'once', 'probe', 'module', 'compile', 'both', 'memo', 'all'].includes(variant)) throw Error('Select a CIR variant');
const linked = !['single','cold'].includes(variant);
const interpret = readOnly || refresh || ['cold','hybrid','once','probe','memo','all'].includes(variant);
""" + source
# Both single-block variants use identical compiler, JIT settings and dispatcher.
for name in ("multiblock", "hoistFastMem", "tailChaining"):
    if source.count(name + ": true,") != 2:
        raise ValueError("unexpected " + name)
    source = source.replace(name + ": true,", name + ": linked,")
for name in ("multiblock_enabled", "direct_chaining_mode"):
    patch(name + ": () => 3,", name + ": () => linked ? 3 : 0,")
patch("mode0_enabled: () => 1,", """mode0_enabled: () => {
                if (kernelRef.exports.kwfex_abi10_cir_exec_range_stats_set(1,0x29c00000n,0x29c01000n) !== 1)
                    throw Error('CIR3 program counter range selection failed');
                if (refresh && kernelRef.exports.kwfex_abi10_cir_rebind_set_enabled(1) !== 1)
                    throw Error('CIR rebind must be selected before CPU initialization');
                if (heat && kernelRef.exports.kwfex_abi10_cir_ghost_set_enabled(1) !== 1)
                    throw Error('Failed to enable eviction heat');
                return 1;
            },""")
patch("    const prevExtra = optsRec.extraImports;", """
    let initialized = false;
    // A second compilation request for the same PC means the dispatcher
    // could not reuse its cold record. Prefer normal JIT then, even if the
    // address space changed. Never use this hint to authorize any code.
    const seen = variant === 'once' ? new Float64Array(16384) : null;
    let bypass = 0;
    const backendStats = {calls:0, ms:0, bytes:0};
    const timed = process.env.CIR_BRIDGE_TIMING === "1";
    const sdkCompiler = Object.create(compiler, {
        compile: {value: (...args) => {
            const started = timed ? performance.now() : 0;
            const result = compiler.compile(...args);
            if (timed) backendStats.ms += performance.now() - started;
            ++backendStats.calls;
            backendStats.bytes += result.block?.byteLength ?? 0;
            return result;
        }},
    });
    const sdkImports = snapshotCompilerMod.createSnapshotImports(sdkCompiler, () => memory);
    const linkedMemo = stacked || twoPage || ['compile', 'both', 'all'].includes(variant) ? createLinkedMemo(sdkImports, () => memory, {twoPage}) : null;
    const originalImports = linkedMemo?.imports ?? sdkImports;
    const memo = (readOnly || ['memo', 'all'].includes(variant) || (refresh && variant !== 'refresh')) ? createCirMemo({expanded}) : null;
    const declineMemo = rememberDeclines ? createDeclineMemo() : null;
    const bridge = createCirTrialCompileBridge({
        compiler, memory: () => memory, kernelExports: () => kernelRef?.exports,
        trialEnabled: interpret,
        probe: variant === 'probe' || refresh || !!memo, memo, readOnly, declineMemo,
        linkedFallback: linked ? originalImports.compile_snapshot : undefined,
    });
    globalThis.cirMetrics = () => {
        const observed = bridge.snapshot();
        observed.variant = variant;
        delete observed.compileTiming.samplesMs;
        return {sdk:{...backendStats}, bridge:observed, bypass, memo:memo?.snapshot(),
            linkedMemo:linkedMemo ? {...linkedMemo.snapshot} : undefined,
            declineMemo:declineMemo?.snapshot(), modules:globalThis.moduleReuseStats?.()};
    };
    const prevExtra = optsRec.extraImports;""")
patch("            ...snapshotCompilerMod.createSnapshotImports(compiler, () => memory),", """
            ...originalImports,
            ...(!interpret && linked ? {} : {
                compile_snapshot: (pc, ptr, length, countPtr, output, capacity, maxInstructions) => {
                    if (!memory) return 0;
                    if (!initialized) {
                        // Inside the first compile call CPU initialization has already
                        // finished. This export only toggles the CPU-private sidecar.
                        if (kernelRef.exports.kwfex_abi10_cir_set_enabled(interpret ? 1 : 0, promoteAfter) !== 1)
                            throw Error('Failed to configure cold interpreter');
                        initialized = true;
                    }
                    if (seen && maxInstructions > 1 && pc > 0n && pc < (1n << 47n)) {
                        const address = Number(pc);
                        const bucket = (address ^ (address >>> 14) ^ (address >>> 25)) & 16383;
                        if (seen[bucket] === address) {
                            ++bypass;
                            return originalImports.compile_snapshot(pc, ptr, length, countPtr, output, capacity, maxInstructions);
                        }
                        seen[bucket] = address;
                    }
                    return bridge.compileSnapshot(pc, ptr, length, countPtr, output, capacity, maxInstructions);
                }
            }),""")
patch("        const exps = kernelRef?.exports;", """
        const exps = kernelRef?.exports;
        const stats = readCirExecStats(exps, memory);
        const rangePtr = Number(exps.kwfex_abi10_cir_exec_range_stats());
        if (!rangePtr) throw Error('No CIR3 execution range diagnostics');
        const range = new BigUint64Array(memory.buffer,rangePtr,6);
        if (range[0] !== 1n || range[1] !== 0x29c00000n || range[2] !== 0x29c01000n)
            throw Error('Unexpected CIR3 program counter range');
        stats.simdEntry = {blocks: Number(range[3]), insns: Number(range[4]),
                           vectorBlocks: Number(range[5]), monotonicNsReads: globalThis.cirTscReads};
        const names = ['none','asid','codeGen','linkEpoch','pfn','absent','short','bytes','pte','mapping','other'];
        const ptr = Number(exps.kwfex_abi10_cir_preexec_auth_reject_stats());
        if (!ptr) throw Error('Missing CIR authorization diagnostics');
        const counts = new BigUint64Array(memory.buffer, ptr, names.length);
        stats.reasons = Object.fromEntries(names.map((name,i)=>[name, Number(counts[i])]));
        const refreshPtr = Number(exps.kwfex_abi10_cir_rebind_stats());
        if (!refreshPtr) throw Error('Missing CIR rebind diagnostics');
        const fresh = new BigUint64Array(memory.buffer, refreshPtr, 2);
        stats.refresh = {active: Number(fresh[0]), recovered: Number(fresh[1])};
        const heatPtr = Number(exps.kwfex_abi10_cir_ghost_stats());
        if (!heatPtr) throw Error('Missing eviction heat diagnostics');
        const heatStats = new BigUint64Array(memory.buffer, heatPtr, 7);
        stats.heat = {promoteAfter, ...Object.fromEntries(
            ['active','count','saved','restored','inherited','replaced','cleared'].map((k,i)=>[k,Number(heatStats[i])]))};
        globalThis.cirFinal = {variant, stats, ...globalThis.cirMetrics()};""")
backend.write_text(source)
