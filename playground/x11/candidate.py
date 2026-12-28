# SPDX-License-Identifier: MIT
"""Prepare a disposable CI install with a verified wafex #144 snapshot."""
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from subprocess import check_output
from zipfile import ZipFile

revision = '871ed2268e057abe89309b9a15c77f345f70fcf6'
fex = 'd53d985827bc07ebd995d61b30ab57377ffb419c'
digest = 'ea2d046439bea1b9adf45274d1d4c3452e3b9c59b20a3e7e61cfdd69aceb2dc2'
stock = '09ae9acda3fec91e190d33751b8595dc8f7b4f05e0eeec035a3ffea75c559d45'
if not Path('dist/lab/apps.ext4').is_file():
    raise ValueError('Expected a lab disk')
data = check_output(['gh', 'api', 'repos/wasys-dev/wafex/actions/artifacts/18045520194/zip'])
if sha256(data).hexdigest() != 'd6ed0db55341e054abf678eec802d0051b22897c0d0d77ccab31818372ec452d':
    raise ValueError('Unexpected artifact for run 52281215452')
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
browser = Path('dist/modules/@wasys-dev/unkernel/dist/core/wasys-backend.js')
if browser.read_text().count(stock) != 1:
    raise ValueError('Unexpected browser SDK pin')
browser.write_text(browser.read_text().replace(stock, digest))
Path('dist/v0.1.0/x86_64/wafex/compiler.wasm').write_bytes(compiler)
print('Lab compiler', revision, fex, digest)
