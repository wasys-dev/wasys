// SPDX-License-Identifier: MIT
// Isolated measurement driver. Use the installed SDK's raw kernel entry to
// control when the real compiler is instantiated, without changing the SDK.
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {serialize, deserialize} from 'node:v8';
import {setTimeout as delay} from 'node:timers/promises';
import {createKernel} from 'wasys/unkernel';
import {createAudit} from './cir-audit.mjs';
import {compareTraces} from './trace-match.mjs';
import {wrapCompiler} from './warm-compiler.mjs';

const arm = process.argv[2];
const recording = arm === 'record' || arm === 'diagnose';
const n = ({short:32, medium:128, long:512})[arm];
assert(recording || n || ['cold','warm','cached'].includes(arm));
const track = name => import(new URL('./trackb/'+name+'.mjs', import.meta.resolve('@wasys-dev/unkernel/node')));
const [compilerLib, blockLib, slots, policy] = await Promise.all(
  ['snapshot-compiler','snapshot-block','slot_host','execution'].map(track));
const now = () => performance.now();
const start = now();
const times = {};
const compile = async (name, file) => {
  const t = now();
  const buf = readFileSync('development/'+file);
  const read = now();
  times[name+'Read'] = read-t;
  const mod = await WebAssembly.compile(buf);
  times[name+'Compile'] = now()-read;
  return mod;
};
const instantiate = async mod => {
  const t = now();
  const c = await compilerLib.createSnapshotCompiler(mod, {
    dispatch:true, memoryProvider:'external', externalProfile:'general',
    multiblock:true, hoistFastMem:true, inlineTlb:false, tailChaining:true, mem32Table32:true,
  });
  times.compilerInit = now()-t;
  return c;
};
let mod, compiler, wrapped, traceLength = 0;
if (arm !== 'cold' && !recording) mod = await compile('compiler','compiler.wasm');
if (mod) {
  compiler = await instantiate(mod);
  wrapped = wrapCompiler(compiler);
  const replayStart = now();
  const trace = deserialize(readFileSync(n ? 'training-'+n+'.bin' : 'training.bin'));
  traceLength = trace.length;
  assert(traceLength > 0);
  wrapped.replay(trace, arm === 'cached');
  times.replay = now()-replayStart;
}
const ready = now();
times.prepare = ready-start;
// Kernel compilation, VM, page authorization, live slot table and guest disk
// are always fresh. In the cold arm both Wasm modules compile concurrently.
const [kernel, compilerMod] = await Promise.all([
  compile('kernel','kernel32.wasm'), mod ?? compile('compiler','compiler.wasm'),
]);
times.modulesReady = now()-ready;
policy.checkRuntime(kernel,compilerMod,'hybrid');
const initrd = readFileSync('runtime/initramfs-alpine-rc.cpio');
let memory, ref;
const host = await slots.createWafexHostRuntime(() => ref, {
  general:true, snapshotBlock:blockLib, memory:()=>memory,
  multiblock:true, hoistFastMem:true, tailChaining:true, mem32Table32:true,
});
compiler ??= await instantiate(compilerMod);
wrapped ??= wrapCompiler(compiler,{record:recording});
const execution = policy.createExecution('hybrid',wrapped.api,compilerLib.createSnapshotImports,
  ()=>memory,()=>ref?.exports);
let serial='', prompt, output, firstCompile, firstInstall, installs=0, installMs=0;
const decoder = new TextDecoder();
let vm;
const bootStart=now();
try {
  vm=await createKernel({
    kernel, initrd, cpus:1, cmdline:'console=hvc0 rdinit=/init', jit:true,
    distro:resolve('disk.ext4'), memoryMiB:512, net:false, vsock:false, log(){},
    extraImports(imports,instance) {
      memory=imports.env.memory;
      ref=instance;
      const u=imports.unkernel ??= {};
      u.kw_host_jit_caps=()=>0;
      u.kw_host_jit_free=host.imports.kw_host_jit_free;
      u.kw_host_jit_compile=(...args)=>{
        const t=now();
        try { return host.imports.kw_host_jit_compile(...args); }
        finally { ++installs; installMs+=now()-t; }
      };
      imports.wafex={mode0_enabled:()=>1,direct_chaining_mode:()=>3,multiblock_enabled:()=>3,
        ...execution.imports,...host.imports.wafex};
    },
    onOutput(data) {
      serial+=typeof data==='string'?data:decoder.decode(data,{stream:true});
      if (!prompt && /^\/ # /m.test(serial)) {
        prompt=now();
        firstCompile=wrapped.snapshot();
        firstInstall={installs,installMs};
        if (recording) traceLength=wrapped.trace.length;
      }
    },
  });
  while (!prompt) {
    assert(now()-ready < 60000,'shell timeout');
    await delay(10);
  }
  times.prompt=prompt-ready;
  times.allIn=prompt-start;
  times.boot=prompt-bootStart;
  let matches;
  if (arm==='record') {
    writeFileSync('training.bin',serialize(wrapped.trace.slice(0,traceLength)),{flag:'wx'});
    for (const size of [32,128,512]) {
      assert(size < traceLength);
      writeFileSync('training-'+size+'.bin',serialize(wrapped.trace.slice(0,size)),{flag:'wx'});
    }
  } else if (arm==='diagnose') {
    const audit=process.env.CIR_OUTPUT_AUDIT ? createAudit() : null;
    matches=compareTraces(deserialize(readFileSync('training.bin')),wrapped.trace.slice(0,traceLength),audit?.compare);
    if (audit) {
      assert(audit.counts.pairs>0);
      matches.outputs=audit.counts;
    }
    assert.equal(matches.cold.total + matches.jit.total,traceLength);
    assert.equal(matches.invalidTraining + matches.cold.invalid + matches.jit.invalid,0);
  }
  const shellStats=execution.snapshot();
  vm.write('echo OS=$(cat /etc/alpine-release); echo ARCH=$(uname -m); /bin/true && echo ELF=$?; echo PIPE=$(printf "a\\nb\\nc\\n" | wc -l); sh -c "exit 42"; echo WAIT=$?; sync; poweroff -f\n');
  const {code}=await vm.exited;
  assert.equal(code,0);
  for (const re of [/^OS=3\.21\.3$/m,/^ARCH=x86_64$/m,/^ELF=0$/m,/^PIPE=\s*3$/m,/^WAIT=42$/m,/reboot: Power down/])
    assert.match(serial.replaceAll('\r',''),re);
  const stats=execution.snapshot().stats;
  assert(stats.insnsExecuted>0 && stats.realFexCirExports>0);
  assert(!stats.fixtureCirExports && !stats.rollbackFailed && !stats.registerWhileBusyViolations);
  assert.equal(Number(ref.exports.kwfex_abi10_backend_shutdown()),0);
  const ptr=Number(ref.exports.kwfex_slot_stats())>>>0;
  const [active,installed,released]=Array.from(new BigUint64Array(memory.buffer,ptr,3),Number);
  assert(active===0 && installed===released && installed>0);
  output={arm,matches,node:process.version,times,traceLength,firstCompile,firstInstall,
    shell:{cold:shellStats.cold.compileCalls,jit:shellStats.calls,promotions:shellStats.stats.promotedEntries},
    code,active,installed,released,insns:stats.insnsExecuted};
} catch(err) {
  console.error(serial.slice(-700));
  throw err;
} finally {
  execution.release();
  wrapped.clear();
  compiler.close();
  host.assertShutdown();
  if (vm) assert.equal((await vm.stop()).code,0);
}
console.log(JSON.stringify({...output,closed:true,compilerClosed:true,peakKiB:process.resourceUsage().maxRSS}));
