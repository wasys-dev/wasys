# SPDX-License-Identifier: MIT
import struct
import zlib
from pathlib import Path

def chunk(name, payload):
    return (struct.pack('>I', len(payload)) + name + payload +
            struct.pack('>I', zlib.crc32(name + payload)))

pixels = Path('frame.rgba').read_bytes()
assert len(pixels) == 640 * 400 * 4
rows = b''.join(b'\0' + pixels[i:i+2560] for i in range(0, len(pixels), 2560))
Path('x11.png').write_bytes(
    b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>2I5B', 640, 400, 8, 6, 0, 0, 0)) +
    chunk(b'IDAT', zlib.compress(rows)) + chunk(b'IEND', b''))
