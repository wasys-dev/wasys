// SPDX-License-Identifier: MIT
// CI only. Build the candidate with WAFEX_H3_NEARBY_PAIR=1, then run:
//   node runner/h3-nearby-trace.mjs [candidate.wasm]
// With h3-span-trace.patch, schema 0x48535001 records are included automatically.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {formatSpanTrace} from './h3-span-format.mjs';
import {createSnapshotCompiler} from '../../emit-host/runtime/snapshot-compiler.mjs';

assert(process.argv.length<=3,'supply at most one candidate compiler path');
const bytes=readFileSync(process.argv[2] ?? 'dist/h3-candidate-compiler.wasm');
const compiler=createSnapshotCompiler(new WebAssembly.Module(bytes),{
  dispatch:true,memoryProvider:'external',externalProfile:'general',
  collectMarkers:false,mem32Table32:true,
});
const opts={multiblock:true,tailChaining:true,hoistFastMem:true,inlineTlb:true,
  mem32Table32:true,branchPage:false};
const PC=0x400000n;
function number(value,name) {
  assert(typeof value==='bigint' && value>=0n && value<=BigInt(Number.MAX_SAFE_INTEGER),
    'invalid '+name);
  return Number(value);
}
function control(id,reset=false) {
  return number(compiler.preRAColdControl(id,reset ? 1n : 0n),'control '+id);
}
const traceAvailable=control(27)===0x48535001;
function startTrace() {
  if (!traceAvailable) return;
  assert.equal(compiler.preRAColdControl(25,0n),0n,'trace all guest RIPs');
  assert.equal(compiler.preRAColdControl(22,1n),1n,'enable and clear span trace');
}
function readTrace() {
  if (!traceAvailable) return null;
  assert.equal(compiler.preRAColdControl(22,0n),0n,'disable span trace');
  const count=control(23), dropped=control(26);
  assert(count<=64,'span trace exceeds capacity');
  const hex=x=>'0x'+BigInt.asUintN(64,x).toString(16);
  const records=Array.from({length:count},(_,index)=>{
    const words=Array.from({length:42},(_,word)=>hex(compiler.preRAColdControl(24,BigInt(index*256+word))));
    // Keep all 64 bits, including signed displacements and operand descriptors.
    const named=(names,start)=>Object.fromEntries(names.map((name,i)=>[name,words[start+i]]));
    const load=['op','size','class','offsetType','scale','baseDescriptor','baseValue',
      'offsetDescriptor','offsetValue','state','resolvedBase','resolvedIndex','resolvedShift','displacement'];
    return {...named(['stop','lastOp','steps','memoryCount','outcome','stream0Base','stream0Index',
      'stream0Shift','stream0Low','stream0High','stream0Count','stream1Count','guestRIP','gates'],0),
      loads:[named(load,14),named(load,28)]};
  });
  return formatSpanTrace({schema:'0x48535001',dropped,records});
}
function compile(label,pc,hex,expectedDecoded,expectedSpan) {
  const code=Buffer.from(hex,'hex');
  control(20,true); control(21,true);
  startTrace();
  let result,spanTrace;
  try { result=compiler.compile(pc,code,32,32,opts); }
  finally { spanTrace=readTrace(); }
  const candidates=control(20,true), emitted=control(21,true);
  assert(result.block instanceof Uint8Array && WebAssembly.validate(result.block),
    label+': valid JIT block required');
  assert.equal(compiler.getUsedBranchPage(),0n,label+': unexpected second page');
  const span=compiler.getLastDecodedBytes(), decoded=result.telemetry?.decoded;
  assert(Number.isSafeInteger(span) && span>0 && span<=code.length,label+': invalid span');
  assert(Number.isSafeInteger(decoded) && decoded>0,label+': missing decoded count');
  if(expectedDecoded!==undefined) assert.equal(decoded,expectedDecoded,label+': decoded');
  if(expectedSpan!==undefined) assert.equal(span,expectedSpan,label+': span');
  assert(emitted<=candidates,label+': more emissions than candidates');
  return {label,pc:'0x'+pc.toString(16),code:hex,span,decoded,wasmBytes:result.block.length,
    candidates,emitted,spanTrace};
}
try {
  console.log('H3_NEARBY_TRACE_COMPILER',JSON.stringify({
    sha:createHash('sha256').update(bytes).digest('hex'),
    spanTraceAvailable:traceAvailable,
  }));
  const cases=[
    // mov rcx,[rdi]; mov rdx,[rdi+8]; ret
    ['original','488b0f488b5708c3',3,8],
    // mov rdx,[rdi+8]; mov rcx,[rdi]; ret
    ['swapped','488b5708488b0fc3',3,8],
    // mov rcx,[rdi]; mov rax,rbx; mov rdx,[rdi+8]; ret
    ['load-regcopy-load','488b0f4889d8488b5708c3',4,11],
    // mov rax,rbx; mov rdx,[rdi+8]; ret (only one explicit load)
    ['regcopy-load','4889d8488b5708c3',3,8],
    // mov rcx,[rdi]; call rax; mov rdx,[rdi+8]; ret.
    // Compile the whole request, then its post-call suffix separately if
    // decoding stopped at the call. A call cannot authorize a shared probe.
    ['call-barrier','488b0fffd0488b5708c3',undefined,undefined],
  ];
  for(const [label,hex,decoded,span] of cases) {
    const record=compile(label,PC,hex,decoded,span);
    console.log('H3_NEARBY_TRACE',JSON.stringify(record));
    if(label==='regcopy-load' || label==='call-barrier')
      assert(record.candidates===0 && record.emitted===0,label+': unexpected pair across barrier');
    if(label==='call-barrier') {
      assert(record.span>=5,'call must be decoded');
      if(record.span===5) {
        const suffix=compile('call-barrier-suffix',PC+5n,'488b5708c3',2,5);
        console.log('H3_NEARBY_TRACE',JSON.stringify(suffix));
        assert(suffix.candidates===0 && suffix.emitted===0,'unexpected suffix pair');
      } else assert.equal(record.span,10,'unexpected partial post-call decode');
    }
  }
  console.log('H3_NEARBY_TRACE_OK');
} finally { compiler.close(); }
