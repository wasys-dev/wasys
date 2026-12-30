// SPDX-License-Identifier: MIT
// Experimental single CPU handoff. No generated code has access to guest RAM.
// The kwemu decoder already checked instruction fetch and the generation.
// Accept only a straight line of non-faulting 32/64-bit register operations
// and an optional final direct branch. No FS/GS, vector, stack or data access.
import {createSnapshotCompiler} from './snapshot-compiler.mjs';

function admitted(bytes, count) {
  let i=0;
  for (let j=0; j<count; ++j) {
    const rex=bytes[i]>=0x40 && bytes[i]<=0x4f ? bytes[i++] : 0;
    const op=bytes[i++];
    if (!rex && j===count-1) {
      if ((op>=0x70 && op<=0x7f) || op===0xeb) return i+1===bytes.length;
      if (op===0xe9) return i+4===bytes.length;
      if (op===0x0f && bytes[i]>=0x80 && bytes[i]<=0x8f) return i+5===bytes.length;
    }
    if (op>=0xb8 && op<=0xbf) { i+=(rex&8)?8:4; continue; }
    if (![1,3,9,11,0x21,0x23,0x29,0x2b,0x31,0x33,0x39,0x3b,0x81,0x83,
          0x85,0x89,0x8b,0xff].includes(op)) return false;
    const modrm=bytes[i++];
    if ((modrm&192)!==192) return false;
    const group=(modrm>>3)&7;
    if (op===0xff && group>1) return false;
    if (op===0x81 || op===0x83) {
      if (group===2 || group===3) return false;
      i+=op===0x81?4:1;
    }
  }
  return i===bytes.length;
}

const FRAME=4096;
function enter(frame,regs) {
  frame.set(regs.subarray(0,16),4);
  frame[3]=regs[16];
  const f=Number(regs[17]&0xfffn);
  const view=new DataView(frame.buffer,FRAME);
  view.setUint32(16,Number(!(f&4)),true);
  view.setUint32(20,f&16,true);
  view.setUint32(1032,((f&192)<<24)|(((f^1)&1)<<29)|((f&2048)<<17),true);
}
function leave(frame,regs) {
  const view=new DataView(frame.buffer,FRAME);
  const nzcv=view.getUint32(1032,true), p=view.getUint8(16);
  const parity=(0x9669>>((p^(p>>4))&15))&1;
  const f=((nzcv>>>24)&192)|(((nzcv>>>29)^1)&1)|((nzcv>>>17)&2048)|
          ((p^view.getUint8(20))&16)|(parity<<2);
  regs.set(frame.subarray(4,20));
  regs[16]=frame[3];
  regs[17]=(regs[17]&~0x8d5n)|BigInt(f);
}
export function makeHot(module) {
  let compiler, memory, frame, view;
  const cache=new Map();
  const stats={calls:0,declined:0,compiles:0,compiledMs:0,entries:0,insns:0,
    loops:0,reused:0,evicted:0,changed:0,closed:false};
  function lower(pc,bytes,n) {
    // A rel32 displacement may wrap across zero (canonical either way).
    // Defer to the CPU fault path near the upper canonical boundary.
    if (pc+0x80001000n>=(1n<<47n)) return null;
    if (n>32 || !admitted(bytes,n)) return null;
    const start=performance.now();
    if (!compiler) {
      compiler=createSnapshotCompiler(module,{dispatch:true,memoryProvider:'external',
        externalProfile:'general',collectMarkers:false,mem32Table32:true});
      memory=new WebAssembly.Memory({initial:2,maximum:32});
      frame=new BigUint64Array(memory.buffer,FRAME,520);
      view=new DataView(memory.buffer,FRAME);
    }
    const {block,telemetry}=compiler.compile(pc,bytes,n,32);
    if (!telemetry?.postRA || telemetry.decoded!==n || compiler.getLastDecodedBytes()!==bytes.length)
      throw Error('hot snapshot span mismatch at '+pc.toString(16));
    const m=new WebAssembly.Module(block);
    const env={memory};
    for (const imp of WebAssembly.Module.imports(m)) {
      if (imp.module==='env' && imp.kind==='function')
        env[imp.name]=()=>{throw Error('unexpected hot helper '+imp.name)};
    }
    const run=new WebAssembly.Instance(m,{env}).exports.run;
    stats.compiles++;
    stats.compiledMs+=performance.now()-start;
    return run;
  }
  function hot(kernelMemory,reg,pc,ptr,len,n,budget) {
    if (stats.closed || !n || n>budget || !len || len>15*n || (pc&4095n)+BigInt(len)>4096n)
      throw Error('bad hot request');
    stats.calls++;
    const bytes=new Uint8Array(kernelMemory.buffer,Number(ptr),len);
    let record=cache.get(pc);
    if (!record || n!==record.n || record.bytes.length!==len ||
        !record.bytes.every((b,i)=>b===bytes[i])) {
      if (record) stats.changed++;
      if (cache.size>=1024) {cache.delete(cache.keys().next().value); stats.evicted++;}
      const snapshot=bytes.slice();
      record={n,bytes:snapshot,run:lower(pc,snapshot,n)};
      cache.set(pc,record);
    } else if (record.run) stats.reused++;
    if (!record.run) {
      if (stats.declined<4 || (len===9 && n===3 && !stats.loopDecline)) {
        console.error('Declined hot candidate',pc.toString(16),n,Array.from(bytes).join(','));
        if (len===9 && n===3) stats.loopDecline=true;
      }
      stats.declined++;
      return 0;
    }
    const regs=new BigUint64Array(kernelMemory.buffer,Number(reg),18);
    if (regs[16]!==pc) throw Error('wrong hot PC');
    enter(frame,regs);
    // Single vCPU, no writes or other guest interactions. Return to the
    // interrupt check after at most 64 back edges, never overdraw the budget.
    let spent=0;
    do {
      // Single-BB ABI counts blocks. The outer kwemu slice counts instructions.
      view.setUint32(4112,1,true);
      const reason=record.run(BigInt(FRAME));
      if (reason!==0n || view.getUint32(4112,true)!==0 || view.getUint8(1808))
        throw Error('bad hot return '+[pc,n,reason,view.getUint32(4112,true)]);
      spent+=n;
    } while (frame[3]===pc && spent+n<=budget && spent<64*n);
    leave(frame,regs);
    stats.entries++;
    stats.insns+=spent;
    stats.loops+=spent/n-1;
    return spent;
  }
  function close() {
    compiler?.close();
    cache.clear();
    compiler=memory=frame=view=undefined;
    stats.closed=true;
  }
  return {hot,close,stats};
}
