# SPDX-License-Identifier: MIT
"""Instrument only the experiment's standalone Node install, after pin checks."""
import shutil
from pathlib import Path

root = Path("consumer/node_modules/@wasys-dev/unkernel/dist")
assert root.resolve().is_relative_to(Path("consumer").resolve())
backend = root / "core/wasys-backend.js"
shutil.copyfile("integration/perf/cir-bridge.mjs", root / "trackb/cir-bridge.mjs")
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
const variant = process.env.CIR_MODE;
if (!['linked', 'single', 'cold', 'hybrid', 'once'].includes(variant)) throw Error('Select a CIR variant');
const linked = ['linked','hybrid','once'].includes(variant);
const interpret = ['cold','hybrid','once'].includes(variant);
""" + source
# Both single-block variants use identical compiler, JIT settings and dispatcher.
for name in ("multiblock", "hoistFastMem", "tailChaining"):
    if source.count(name + ": true,") != 2:
        raise ValueError("unexpected " + name)
    source = source.replace(name + ": true,", name + ": linked,")
for name in ("multiblock_enabled", "direct_chaining_mode"):
    patch(name + ": () => 3,", name + ": () => linked ? 3 : 0,")
patch("    const prevExtra = optsRec.extraImports;", """
    let initialized = false;
    // A second compilation request for the same PC means the dispatcher
    // could not reuse its cold record. Prefer normal JIT then, even if the
    // address space changed. Never use this hint to authorize any code.
    const seen = variant === 'once' ? new Float64Array(16384) : null;
    let bypass = 0;
    const originalImports = snapshotCompilerMod.createSnapshotImports(compiler, () => memory);
    const bridge = createCirTrialCompileBridge({
        compiler, memory: () => memory, kernelExports: () => kernelRef?.exports,
        trialEnabled: interpret,
        linkedFallback: linked ? originalImports.compile_snapshot : undefined,
    });
    const prevExtra = optsRec.extraImports;""")
patch("            ...snapshotCompilerMod.createSnapshotImports(compiler, () => memory),", """
            ...originalImports,
            ...(variant === 'linked' ? {} : {
                compile_snapshot: (pc, ptr, length, countPtr, output, capacity, maxInstructions) => {
                    if (!memory) return 0;
                    if (!initialized) {
                        // Inside the first compile call CPU initialization has already
                        // finished. This export only toggles the CPU-private sidecar.
                        if (kernelRef.exports.kwfex_abi10_cir_set_enabled(interpret ? 1 : 0, 32) !== 1)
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
        console.error('CIR_FINAL', JSON.stringify({variant, stats}));
        globalThis.cirFinal = {variant, stats, bypass};""")
backend.write_text(source)
