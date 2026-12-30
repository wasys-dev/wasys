# SPDX-License-Identifier: MIT
"""Stage one verified compiler and its corresponding host in a disposable CI tree."""
import hashlib
import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location('h3', 'playground/runner/import-h3.py')
h3 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h3)
wasm = h3.load_compiler(h3.ALIGNED_CONTROL, '6b23ac513b0ab55924c264c708745bef0d96d4a3')
dest = Path('playground/dist/run')
dest.mkdir(exist_ok=True, parents=True)
(dest / 'loop.mjs').write_bytes(Path('integration/kwcold/loop.mjs').read_bytes())
(dest / 'hot.mjs').write_bytes(Path('integration/kwcold/hot.mjs').read_bytes())
(dest.parent / 'hot-compiler.wasm').write_bytes(wasm)
print('HOT_COMPILER', hashlib.sha256(wasm).hexdigest())
for name in ['snapshot-compiler.mjs', 'snapshot-block.mjs', 'fastmem-helpers-wasm.mjs']:
    src = (Path('wf-host/runtime') / name).read_text()
    if name == 'snapshot-compiler.mjs':
        src = (src.replace('globalThis.crypto.getRandomValues(target.subarray(off, Math.min(off + 65536, target.byteLength)));',
                           'const chunk = new Uint8Array(Math.min(65536,target.byteLength-off)); globalThis.crypto.getRandomValues(chunk); target.set(chunk,off);')
                  .replace('process.hrtime.bigint()', 'BigInt(Math.floor(performance.now()*1e6))')
                  .replace('Buffer.from(bytes(ptr,len)).toString()', 'new TextDecoder().decode(bytes(ptr,len).slice())')
                  .replace('process.stderr.write(Buffer.from(bytes(p,n)))', 'console.error(new TextDecoder().decode(bytes(p,n).slice()))')
                  .replace('process.stderr.write(Buffer.from(bytes(b,c)))', 'console.error(new TextDecoder().decode(bytes(b,c).slice()))')
                  .replace('Buffer.from(bytes(ptr,len))', 'Uint8Array.from(bytes(ptr,len))'))
        if 'Buffer.from(' in src or 'process.' in src:
            raise ValueError('unexpected Node dependency')
    (dest / name).write_text(src)
