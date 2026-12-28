# SPDX-License-Identifier: MIT
"""Prepare a disposable CI install with a verified wafex main snapshot."""
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from subprocess import check_output
from zipfile import ZipFile

revision = '087724f1b4029af805becf702dd78dc5c8432e06'
fex = 'd53d985827bc07ebd995d61b30ab57377ffb419c'
digest = '295f8e6b8f3e0089e0b4d14d3be0d79736a82b0b12219dcc1ada0a0a54f8a948'
stock = '09ae9acda3fec91e190d33751b8595dc8f7b4f05e0eeec035a3ffea75c559d45'
if not Path('dist/lab/apps.ext4').is_file():
    raise ValueError('Expected a lab disk')
data = check_output(['gh', 'api', 'repos/wasys-dev/wafex/actions/artifacts/18003693620/zip'])
if sha256(data).hexdigest() != 'b7d9bd7f6404b4fd9917fbe16c774bda4c92b8f0665b14d0af824af92ab3a978':
    raise ValueError('Unexpected artifact for run 52181468642')
with ZipFile(BytesIO(data)) as archive:
    if archive.read('revisions.txt').decode().splitlines() != [revision, fex]:
        raise ValueError('Unexpected source pair')
    compiler = archive.read('compiler.wasm')
if sha256(compiler).hexdigest() != digest:
    raise ValueError('Compiler checksum mismatch')
backend = Path('node_modules/@wasys-dev/unkernel/dist/core/wasys-backend.js')
if not backend.resolve().is_relative_to(Path('node_modules').resolve()):
    raise ValueError('Expected a standalone npm install')
text = backend.read_text()
if text.count(stock) != 1:
    raise ValueError('Unexpected baseline')
backend.write_text(text.replace(stock, digest))
Path('dist/v0.1.0/x86_64/wafex/compiler.wasm').write_bytes(compiler)
print('Lab compiler', revision, fex, digest)
