# SPDX-License-Identifier: MIT
"""Instrument only the experiment's standalone Node install, after pin checks."""
import shutil
from pathlib import Path

root = Path("consumer/node_modules/@wasys-dev/unkernel/dist")
assert root.resolve().is_relative_to(Path("consumer").resolve())
backend = root / "core/wasys-backend.js"
shutil.copyfile("integration/perf/cir-bridge.mjs", root / "trackb/cir-bridge.mjs")
shutil.copyfile("development/snapshot-compiler.mjs", root / "trackb/snapshot-compiler.mjs")
source = backend.read_text()


def patch(old, new):
    global source
    if source.count(old) != 1:
        raise ValueError("unknown SDK template " + old)
    source = source.replace(old, new)


source = """import {createCirTrialCompileBridge, readCirExecStats} from '../trackb/cir-bridge.mjs';
const variant = process.env.CIR_MODE;
if (!['linked', 'single', 'cold'].includes(variant)) throw Error('Select a CIR variant');
const linked = variant === 'linked';
""" + source
# Both single-block variants use identical compiler, JIT settings and dispatcher.
for name in ("multiblock", "hoistFastMem", "tailChaining"):
    if source.count(name + ": true,") != 3:
        raise ValueError("unexpected " + name)
    source = source.replace(name + ": true,", name + ": linked,")
for name in ("multiblock_enabled", "direct_chaining_mode"):
    patch(name + ": () => 3,", name + ": () => linked ? 3 : 0,")
patch("    const prevExtra = optsRec.extraImports;", """
    let initialized = false;
    const bridge = createCirTrialCompileBridge({
        compiler, memory: () => memory, kernelExports: () => kernelRef?.exports,
        trialEnabled: variant === 'cold',
    });
    const prevExtra = optsRec.extraImports;""")
patch("                const guestBytes = new Uint8Array(memory.buffer, u32(ptr), u32(length)).slice();", """
                if (!linked) {
                    if (!initialized) {
                        // Inside the first compile call CPU initialization has already
                        // finished. This export only toggles the CPU-private sidecar.
                        if (kernelRef.exports.kwfex_abi10_cir_set_enabled(variant === 'cold' ? 1 : 0, 32) !== 1)
                            throw Error('Failed to configure cold interpreter');
                        initialized = true;
                    }
                    return bridge.compileSnapshot(pc, ptr, length, countPtr, output, capacity, maxInstructions);
                }
                const guestBytes = new Uint8Array(memory.buffer, u32(ptr), u32(length)).slice();""")
patch("        const exps = kernelRef?.exports;", """
        const exps = kernelRef?.exports;
        const stats = readCirExecStats(exps, memory);
        console.error('CIR_FINAL', JSON.stringify({variant, stats}));
        globalThis.cirFinal = {variant, stats};""")
backend.write_text(source)
