// SPDX-License-Identifier: MIT
// Reloc-free static PIE fixtures. All caller/leaf/continuation code is on
// one page. Each phase is gated so CI can read compiler counters separately.
import {createHash} from 'node:crypto';

const SIZE=0x400, WARMUP=1000, ITERATIONS=1000000;
function u32(n) { return [n&255,(n>>>8)&255,(n>>>16)&255,(n>>>24)&255]; }

function build(kind) {
  if (kind!=='call' && kind!=='loop') throw Error('Invalid fixture kind');
  const image=Buffer.alloc(SIZE), labels=Object.create(null), refs=[];
  image.set([0x7f,0x45,0x4c,0x46,2,1,1,0],0);
  image.writeUInt16LE(3,16);             // ET_DYN, no interpreter or relocations
  image.writeUInt16LE(62,18);
  image.writeUInt32LE(1,20);
  image.writeBigUInt64LE(0x100n,24);
  image.writeBigUInt64LE(64n,32);
  image.writeUInt16LE(64,52);
  image.writeUInt16LE(56,54);
  image.writeUInt16LE(2,56);
  function phdr(off,type,flags,offset,addr,filesz,memsz,align) {
    image.writeUInt32LE(type,off);
    image.writeUInt32LE(flags,off+4);
    for (const [i,v] of [offset,addr,addr,filesz,memsz,align].entries())
      image.writeBigUInt64LE(BigInt(v),off+8+8*i);
  }
  phdr(64,1,5,0,0,SIZE,SIZE,4096);       // PT_LOAD, R|X
  phdr(120,0x6474e551,6,0,0,0,0,16);     // PT_GNU_STACK, R|W
  let at=0x100;
  function emit(...bytes) {
    if (at+bytes.length>image.length) throw Error('Fixture overflow');
    image.set(bytes,at); at+=bytes.length;
  }
  function seek(pos) {
    if (pos<at || pos>=image.length) throw Error('Fixture layout overlap');
    at=pos;
  }
  function label(name) {
    if (Object.hasOwn(labels,name)) throw Error('Duplicate fixture label');
    labels[name]=at;
  }
  function ref(op,name,width=4) {
    emit(...op);
    const pos=at;
    emit(...Array(width).fill(0));
    refs.push({pos,name,width});
  }
  function mov(op,n) { emit(op,...u32(n)); }
  function r8(n) { emit(0x41,0xb8,...u32(n)); }
  const upper=kind.toUpperCase(), expected=ITERATIONS*8;
  const ready='H3_'+upper+'_READY\n', warm='H3_'+upper+'_WARM\n', done='H3_'+upper+'_DONE '+expected+'\n';
  function writeMessage(name,message) {
    const len=Buffer.byteLength(message,'ascii');
    if (len>127) throw Error('Fixture message too long');
    mov(0xb8,1); mov(0xbf,1);
    ref([0x48,0x8d,0x35],name);           // lea rsi,[rip+message]
    mov(0xba,len);
    emit(0x0f,0x05,0x83,0xf8,len);
    ref([0x0f,0x85],'fail');             // require complete write
  }
  function readGate() {
    // read(0, scratch, 2); accept exactly "1\n".
    emit(0x48,0x83,0xec,0x08,0x31,0xc0,0x31,0xff,0x48,0x89,0xe6);
    mov(0xba,2);
    emit(0x0f,0x05,0x83,0xf8,0x02);
    ref([0x0f,0x85],'fail');
    emit(0x66,0x81,0x3c,0x24,0x31,0x0a);
    ref([0x0f,0x85],'fail');
    emit(0x48,0x83,0xc4,0x08);
  }
  function startLoop(n,phase) {
    r8(phase); mov(0xb9,n); emit(0x31,0xc0);
    // The indirect entry prevents the frontend from absorbing the caller
    // into the setup block. RIP-relative addressing keeps the PIE reloc-free.
    ref([0x4c,0x8d,0x1d],'caller');      // lea r11,[rip+caller]
    emit(0x41,0xff,0xe3);                 // jmp r11
  }
  writeMessage('readyText',ready);
  readGate();
  startLoop(WARMUP,0);
  seek(0x180); label('caller');
  // A 32-bit RIP-relative result is observable: the continuation verifies it
  // against the same address. This makes the original block unbindable without
  // disabling the compiler's frame certificate checks.
  emit(0x8d,0x15,0,0,0,0);               // lea edx,[rip+0]
  label('body');
  if (kind==='call') {
    ref([0xe8],'leaf');                  // forward direct CALL
    label('continuation');
  } else {
    emit(0x83,0xc0,0x05);                // self-loop control, no CALL
  }
  ref([0x44,0x8d,0x0d],'body');          // lea r9d,[rip+body]
  emit(0x83,0xc0,0x03,0xff,0xc9);       // add eax,3; dec ecx
  ref([0x75],'caller',1);
  ref([0xe9],'afterLoop');
  seek(0x1c0);
  if (kind==='call') {
    label('leaf');
    emit(0x83,0xc0,0x05,0xc3);          // add eax,5; ret
  }
  seek(0x1e0); label('afterLoop');
  emit(0x44,0x39,0xca);                  // cmp edx,r9d
  ref([0x0f,0x85],'fail');
  emit(0x45,0x85,0xc0);
  ref([0x0f,0x85],'done');
  mov(0x3d,WARMUP*8);
  ref([0x0f,0x85],'fail');
  writeMessage('warmText',warm);
  readGate();
  startLoop(ITERATIONS,1);
  label('done');
  mov(0x3d,expected);
  ref([0x0f,0x85],'fail');
  writeMessage('doneText',done);
  readGate();                            // remain blocked for final counters
  emit(0x31,0xff);
  ref([0xe9],'exit');
  label('fail'); mov(0xbf,1);
  label('exit'); mov(0xb8,60); emit(0x0f,0x05);
  seek(0x340); label('readyText'); emit(...Buffer.from(ready,'ascii'));
  seek(0x380); label('warmText'); emit(...Buffer.from(warm,'ascii'));
  seek(0x3c0); label('doneText'); emit(...Buffer.from(done,'ascii'));
  for (const {pos,name,width} of refs) {
    if (!Object.hasOwn(labels,name)) throw Error('Missing fixture label '+name);
    const delta=labels[name]-(pos+width);
    if (width===1) {
      if (delta < -128 || delta > 127) throw Error('Fixture branch out of range');
      image.writeInt8(delta,pos);
    } else image.writeInt32LE(delta,pos);
  }
  if ((labels.caller>>>12)!==(labels.afterLoop>>>12) ||
      (kind==='call' && (labels.continuation!==labels.body+5 ||
        labels.leaf<=labels.continuation || (labels.leaf>>>12)!==(labels.caller>>>12))))
    throw Error('Invalid same-page fixture layout');
  return Object.freeze({ready,warm,done,sha256:createHash('sha256').update(image).digest('hex'),
    base64:image.toString('base64')});
}

export function createSamePageWorkload() {
  return {warmup:WARMUP,iterations:ITERATIONS,call:build('call'),loop:build('loop')};
}
