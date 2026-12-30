// SPDX-License-Identifier: MIT
// Linux/amd64 SysV: xor eax,eax; add rax,rdi; sub rdi,1; jnz add; ret.
// The back edge lands at the first instruction of the loop, not inside it.
const iterations = 5_000_000;
const expected = (BigInt(iterations) * (BigInt(iterations) + 1n) / 2n).toString();
const code = '31c04801f84883ef0175f7c3';

// Runs in the existing Python guest. The shell receives one short line; the
// encoded source also keeps marker names out of the terminal's command echo.
const source = `import ctypes, mmap, os, time
assert os.uname().machine == 'x86_64'
n = ${iterations}
want = n * (n + 1) // 2
code = bytes.fromhex('${code}')
mem = mmap.mmap(-1, mmap.PAGESIZE, flags=mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS, prot=mmap.PROT_READ | mmap.PROT_WRITE)
mem.write(code)
addr = ctypes.addressof(ctypes.c_char.from_buffer(mem))
libc = ctypes.CDLL(None, use_errno=True)
libc.mprotect.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int)
libc.mprotect.restype = ctypes.c_int
if libc.mprotect(addr, mmap.PAGESIZE, mmap.PROT_READ | mmap.PROT_EXEC):
    raise OSError(ctypes.get_errno(), 'mprotect')
fn = ctypes.CFUNCTYPE(ctypes.c_uint64, ctypes.c_uint64)(addr)
print('KWCOLD_PROBE_READY', flush=True)
input()
def run(label):
    start = time.perf_counter_ns()
    value = fn(n)
    elapsed = time.perf_counter_ns() - start
    assert value == want and elapsed > 0, (value, want, elapsed)
    print(f'{label} {value} {elapsed}', flush=True)
run('KWCOLD_PROBE_FIRST')
input()
run('KWCOLD_PROBE_REUSE')
input()
del fn
mem.close()
print('KWCOLD_PROBE_CLOSED', flush=True)
`;

export async function probe({ send, marker, sample }) {
  const encoded = Buffer.from(source, 'utf8').toString('base64');
  const cmd = `python3 -c 'import base64;exec(base64.b64decode("${encoded}"))' && echo KWCOLD_''PROBE_EXIT_OK || echo KWCOLD_''PROBE_EXIT_FAIL`;
  const start = await send(cmd);
  const ready = await marker('KWCOLD_PROBE_READY');
  await sample('kwcold-probe-ready');
  const firstStart = await send('1');
  const firstEnd = await marker('KWCOLD_PROBE_FIRST ' + expected + ' ');
  await sample('kwcold-probe-first');
  const reuseStart = await send('1');
  const reuseEnd = await marker('KWCOLD_PROBE_REUSE ' + expected + ' ');
  await sample('kwcold-probe-reuse');
  await send('1');
  await marker('KWCOLD_PROBE_CLOSED');
  await marker('KWCOLD_PROBE_EXIT_OK');
  await sample('kwcold-probe-exit');
  if (![start, ready, firstStart, firstEnd, reuseStart, reuseEnd].every(Number.isFinite) ||
      ready < start || firstEnd <= firstStart || reuseEnd <= reuseStart)
    throw Error('Invalid fixed-loop probe timing');
  // Guest-only nanoseconds are printed next to the checked values in the
  // serial log; these host intervals include terminal input and output.
  return { iterations, expected, setupMs: ready - start,
    firstMs: firstEnd - firstStart, reuseMs: reuseEnd - reuseStart };
}
