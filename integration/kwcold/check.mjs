// SPDX-License-Identifier: MIT
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {makeHot} from '../../playground/dist/run/hot.mjs';
const {hot,close,stats}=makeHot(new WebAssembly.Module(readFileSync('playground/dist/hot-compiler.wasm')));
const mem=new WebAssembly.Memory({initial:1});
const regs=new BigUint64Array(mem.buffer,0,18);
const pc=0x7fff89d8b002n;
const code=new Uint8Array(mem.buffer,1024,16);
function run(hex,n,budget) {
  code.set(Buffer.from(hex,'hex'));
  return hot(mem,0n,pc,1024n,hex.length/2,n,budget);
}
regs[16]=pc; regs[17]=0x202n; regs[7]=100n;
assert.equal(run('488b07',1,1),0);
assert.equal(stats.compiles,0);
assert.equal(run('4801f84883ef0175f7',3,192),192);
assert.equal(regs[16],pc);
assert.equal(regs[7],36n);
assert.equal(run('4801f84883ef0175f7',3,192),108);
assert.equal(regs[0],5050n);
assert.equal(regs[16],pc+9n);
assert.equal(regs[17],0x246n);
assert.equal(stats.compiles,1);
regs[16]=pc;
assert.equal(run('4883c001',1,1),1);
assert.equal(regs[0],5051n);
assert.equal(regs[16],pc+4n);
close();
console.log('HOT_ABI_PASS',stats);
