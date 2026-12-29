// SPDX-License-Identifier: MIT
// Browser Linux functional probe. The caller supplies the shell's send/marker.
const source = `
import ctypes, mmap, os, struct, sys

if os.uname().machine != "x86_64":
    raise RuntimeError("expected x86_64")
libc = ctypes.CDLL(None, use_errno=True)
libc.mprotect.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int]
libc.mprotect.restype = ctypes.c_int
size = mmap.PAGESIZE
rw = mmap.PROT_READ | mmap.PROT_WRITE
rx = mmap.PROT_READ | mmap.PROT_EXEC
mem = mmap.mmap(-1, size, flags=mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS, prot=rw)
addr = ctypes.addressof(ctypes.c_char.from_buffer(mem))

def protect(prot):
    if libc.mprotect(addr, size, prot) != 0:
        raise OSError(ctypes.get_errno(), "mprotect")

def check_mapping(expected):
    with open("/proc/self/maps", encoding="ascii") as maps:
        for line in maps:
            span, perms, *_ = line.split()
            lo, hi = (int(n, 16) for n in span.split("-"))
            if lo <= addr and addr + size <= hi:
                if perms[:3] != expected:
                    raise RuntimeError("unexpected mapping permissions: " + perms)
                return
    raise RuntimeError("mapping missing")

values = (17, 42) if sys.argv[1] == "forward" else (42, 17)
try:
    fn = ctypes.CFUNCTYPE(ctypes.c_int)(addr)
    check_mapping("rw-")
    for i, value in enumerate(values):
        if i:
            protect(rw)
            check_mapping("rw-")
            if ctypes.addressof(ctypes.c_char.from_buffer(mem)) != addr:
                raise RuntimeError("mapping address changed")
        mem.seek(0)
        mem.write(b"\\xb8" + struct.pack("<I", value) + b"\\xc3")
        protect(rx)
        check_mapping("r-x")
        actual = fn()
        if actual != value:
            raise RuntimeError("stale code: expected %d, got %d" % (value, actual))
    print("cache-revocation", sys.argv[1], os.getpid(), hex(addr), values, flush=True)
finally:
    mem.close()
`;

const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";

export async function checkRevocation(send, marker) {
  for (const [order, suffix] of [['forward', 'DONE_0'], ['reverse', 'DONE_1']]) {
    // Keep the marker split in the echoed command. The shell emits it only
    // after the Python process has checked both calls and closed its mapping.
    const prefix = 'WASYS_REVOCATION_';
    const command = 'python3 -c ' + shellQuote('exec(' + JSON.stringify(source) + ')') +
      ' ' + order + " && printf '\\n%s%s\\n' " + shellQuote(prefix) + ' ' + shellQuote(suffix);
    await send(command);
    await marker(prefix + suffix);
  }
}
