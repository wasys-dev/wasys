// SPDX-License-Identifier: MIT
// Action-only codegen witness. This runs outside the Chrome Linux timings.
import {createSnapshotCompiler} from '../dist/off/@wasys-dev/unkernel/dist/trackb/snapshot-compiler.mjs';
import {readFileSync} from 'node:fs';
import {strict as assert} from 'node:assert';
import {createHash} from 'node:crypto';
const inputs = [
  ['interleaved','488b0f488b5040488b47104803040ac3',5],
  ['leaf-tls','64488b042500000000488b0f488b5040488b47104803040ac3',6],
  ['two-base','488b0f488b5640488b4710c3',4],
  ['four-base','488b0f488b5640488b4308488b4108c3',5],
];
for (const file of ['h3-compiler','h3-candidate-compiler']) {
  const module = new WebAssembly.Module(readFileSync('dist/'+file+'.wasm'));
  const compiler = createSnapshotCompiler(module,{dispatch:true,memoryProvider:'external',
    externalProfile:'general',collectMarkers:false,mem32Table32:true});
  try {
    for (const frame of [false,true]) {
      if (frame) assert.equal(compiler.preRAColdControl(8,1n),1n);
      for (const [name,hex,count] of inputs) {
        const {block,telemetry}=compiler.compile(0x400000n,Buffer.from(hex,'hex'),64,4096,
          {multiblock:true,tailChaining:true,inlineTlb:true,hoistFastMem:true,mem32Table32:true});
        assert.equal(telemetry.decoded,count);
        const mod=new WebAssembly.Module(block);
        console.log('H3_EMISSION',JSON.stringify({file,frame,name,count,size:block.byteLength,
          sha:createHash('sha256').update(block).digest('hex'),imports:WebAssembly.Module.imports(mod).length}));
      }
    }
  } finally {compiler.close();}
}
