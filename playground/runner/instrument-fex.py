#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Instrument the pinned Wafex snapshot compiler in a CI checkout.

Usage: python3 instrument-fex.py /path/to/wafex

The compiler's Wasm instance must receive a `pilot` import, for example:

    const imports = {...existingImports, pilot: {stage(phase) {
      // 1: GenerateIR (including RA when run); 2: Wasm lowering;
      // 3: single-region module finalization and byte copy.
      // 0: end the current phase. Accumulate elapsed time using performance.now().
    }}};
    const instance = await WebAssembly.instantiate(compilerModule, imports);

The hook runs synchronously. Keep it non-throwing and track phase 0 as the
end of the active phase. Unmeasured work includes other compiler steps,
including builder setup; subtract the measured phases from total time to
estimate it. The non-x86 and batch paths are intentionally unmeasured.
"""

import argparse
from pathlib import Path


SOURCE = Path("Source/Interface/Core/GuestIRCompiler.cpp")

DECLARATION = """\
#if defined(__wasm__) && defined(WAFEX_SNAPSHOT_COMPILER)
extern "C" __attribute__((import_module("pilot"), import_name("stage")))
void wafex_pilot_stage(unsigned phase);
#define WAFEX_PILOT_STAGE(phase) wafex_pilot_stage(phase)
#else
#define WAFEX_PILOT_STAGE(phase) ((void)0)
#endif
"""

GENERATE_IR = """\
      auto Generated = CtxImpl->GenerateIR(Thread, Region.EntryPC, false, Region.MaxInstructions);
"""
LOWER_X86 = """\
      OutCompilation = FEXCore::CPU::CompileWasm64IR(
          *Generated.IRView, Region.EntryPC, false, std::nullopt, BlockImports, FEXCore::IR::OpSize::i64Bit);
"""
LOWER_RESTORED = """\
        Compilation = FEXCore::CPU::CompileWasm64IR(
            RestoredView, EntryPC, false, std::nullopt, BlockImports,
            FEXCore::IR::OpSize::i64Bit);
"""
FINALIZE = """\
  if (Compilation.PrivateGlobalCount == 0u) {
    const auto ModuleVec = Builder.Finalize();
    Result.WasmModuleBytes.assign(ModuleVec.begin(), ModuleVec.end());
  } else {
    thread_local std::vector<CodeEmitter::ModuleBuilder::GlobalDef> PrivateGlobals;
    PrivateGlobals.assign(
        Compilation.PrivateGlobalCount, {CodeEmitter::ValType::I64, UINT64_C(0x100000000)});
    const auto ModuleVec = Builder.FinalizeWithGlobals(PrivateGlobals);
    Result.WasmModuleBytes.assign(ModuleVec.begin(), ModuleVec.end());
  }
"""

# Check every original anchor and its pinned location before modifying anything.
# In particular, keep the GenerateIR result in its original scope: the surrounding
# guards and early returns must retain their original lifetimes.
EDITS = (
    ("declaration", 2, '#include "GuestIRCompiler.h"\n',
     '#include "GuestIRCompiler.h"\n' + DECLARATION),
    ("x86 GenerateIR", 895, GENERATE_IR,
     "      WAFEX_PILOT_STAGE(1);\n" + GENERATE_IR + "      WAFEX_PILOT_STAGE(0);\n"),
    ("x86 lowering", 1138, LOWER_X86,
     "      WAFEX_PILOT_STAGE(2);\n" + LOWER_X86 + "      WAFEX_PILOT_STAGE(0);\n"),
    ("restored lowering", 1837, LOWER_RESTORED,
     "        WAFEX_PILOT_STAGE(2);\n" + LOWER_RESTORED + "        WAFEX_PILOT_STAGE(0);\n"),
    ("single-region finalization", 2151, FINALIZE,
     "  WAFEX_PILOT_STAGE(3);\n" + FINALIZE + "  WAFEX_PILOT_STAGE(0);\n"),
)


def instrument(source: str) -> str:
    for name, line, anchor, _ in EDITS:
        count = source.count(anchor)
        if count != 1:
            raise ValueError(f"{name}: expected one source anchor, found {count}")
        actual = source.count("\n", 0, source.index(anchor)) + 1
        if actual != line:
            raise ValueError(f"{name}: expected line {line}, found {actual}")
    for _, _, anchor, replacement in EDITS:
        source = source.replace(anchor, replacement, 1)
    return source


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path, help="Wafex checkout at 38d80285")
    args = parser.parse_args()
    path = args.checkout / SOURCE
    try:
        source = path.read_bytes().decode("utf-8")
        updated = instrument(source)
        path.write_bytes(updated.encode("utf-8"))
    except (OSError, UnicodeError, ValueError) as error:
        parser.exit(1, f"instrument-fex: {path}: {error}\n")
    print(f"Instrumented {path} for pilot.stage")


if __name__ == "__main__":
    main()
