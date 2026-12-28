#!/bin/sh
# SPDX-License-Identifier: MIT
set -eu
python3 oci/export.py python:3.12-alpine python3 -c '
import platform, sqlite3, sys
db = sqlite3.connect(":memory:")
print("CPython", sys.version.split()[0], platform.machine())
print("SQLite answer", db.execute("SELECT 6*7").fetchone()[0])
'
