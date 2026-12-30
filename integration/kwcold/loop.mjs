// SPDX-License-Identifier: MIT
// Experimental wrapper for hot.mjs's single-vCPU, register-only snapshots.
// createColdLoop(memory, run) returns a Wasm function:
//   loop(frame: i64, pc: i64, maxPasses: i32) -> i32
// Pass the exact non-shared memory bound to the exported Wasm run function.
// The caller must cap maxPasses to min(64, floor(instructionBudget / n)).
// The returned pass count replaces the JS do/while count in hot.mjs.

const RIP = 24, FAULT = 1808, BUDGET = 4112, FRAME_SIZE = 4160;

// Minimal standard Wasm binary encoding; no assembler or JS callback in
// the loop. Imported run is linked as a Wasm function with type (i64)->i64.
function unsigned(n) {
  const out = [];
  do {
    const b = n & 127;
    n = Math.floor(n / 128);
    out.push(b | (n ? 128 : 0));
  } while (n);
  return out;
}
function signed(n) {
  n = BigInt(n);
  const out = [];
  for (;;) {
    const b = Number(n & 127n);
    n >>= 7n;
    const done = (n === 0n && !(b & 64)) || (n === -1n && (b & 64));
    out.push(b | (done ? 0 : 128));
    if (done) return out;
  }
}
function vector(items) { return [...unsigned(items.length), ...items.flat()]; }
function name(s) {
  const bytes = [...new TextEncoder().encode(s)];
  return [...unsigned(bytes.length), ...bytes];
}
function section(id, bytes) { return [id, ...unsigned(bytes.length), ...bytes]; }

function build() {
  const i32 = 0x7f, i64 = 0x7e;
  const type = (args, results) => [0x60, ...vector(args), ...vector(results)];
  const types = section(1, vector([type([i64], [i64]), type([i64, i64, i32], [i32])]));
  // A memory32, non-shared import. The linker rejects other memory types.
  const imports = section(2, vector([
    [...name('env'), ...name('memory'), 0x02, 0x00, 0x01],
    [...name('env'), ...name('run'), 0x00, ...unsigned(0)],
  ]));
  const funcs = section(3, vector([unsigned(1)]));
  const exports = section(7, vector([[...name('loop'), 0x00, ...unsigned(1)]]));
  const body = [];
  const op = (...bytes) => body.push(...bytes);
  const get = i => op(0x20, ...unsigned(i));
  const i32const = n => op(0x41, ...signed(n));
  const i64const = n => op(0x42, ...signed(n));
  const frameAddress = () => { get(0); op(0xa7); }; // i32.wrap_i64
  const mem = (opcode, align, offset) => op(opcode, ...unsigned(align), ...unsigned(offset));
  const trapIf = () => op(0x04, 0x40, 0x00, 0x0b); // if; unreachable; end

  // One i32 local, the number of completed passes (local 3).
  op(0x01, 0x01, i32);
  // Validate the cap as unsigned, including negative i32 values.
  get(2); op(0x45); trapIf();                 // i32.eqz
  get(2); i32const(64); op(0x4b); trapIf();  // i32.gt_u
  // Reject truncation and a frame extending beyond current linear memory.
  get(0); i64const(0x100000000n - BigInt(FRAME_SIZE)); op(0x56); trapIf(); // i64.gt_u
  get(0); i64const(FRAME_SIZE); op(0x7c);     // i64.add
  op(0x3f, 0x00, 0xad); i64const(16); op(0x86, 0x56); trapIf();
  // The compiled function is valid only for the supplied initial PC.
  frameAddress(); mem(0x29, 3, RIP); get(1); op(0x52); trapIf(); // i64.ne
  op(0x02, 0x40, 0x03, 0x40);                // block $done; loop $again
  frameAddress(); i32const(1); mem(0x36, 2, BUDGET);
  get(0); op(0x10, 0x00); i64const(0); op(0x52); trapIf(); // run != 0
  frameAddress(); mem(0x28, 2, BUDGET); trapIf();
  frameAddress(); mem(0x2d, 0, FAULT); trapIf();
  get(3); i32const(1); op(0x6a, 0x22, 0x03); // passes += 1, local.tee 3
  get(2); op(0x4f, 0x0d, 0x01);              // passes >= cap: break $done
  frameAddress(); mem(0x29, 3, RIP); get(1); op(0x52, 0x0d, 0x01);
  op(0x0c, 0x00, 0x0b, 0x0b);                // continue; end loop; end block
  get(3); op(0x0b);
  const code = section(10, vector([[...unsigned(body.length), ...body]]));
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...types, ...imports, ...funcs, ...exports, ...code]);
}

let module;
export function createColdLoop(memory, run) {
  if (!(memory instanceof WebAssembly.Memory) || !(memory.buffer instanceof ArrayBuffer))
    throw new TypeError('Cold loop requires non-shared Wasm memory');
  // A table accepts Wasm functions, but rejects ordinary JS functions.
  // The Wasm import below also checks the exact function signature.
  new WebAssembly.Table({element: 'anyfunc', initial: 1}).set(0, run);
  module ??= new WebAssembly.Module(build());
  return new WebAssembly.Instance(module, {env: {memory, run}}).exports.loop;
}
