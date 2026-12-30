# SPDX-License-Identifier: MIT
FROM alpine:3.23
COPY c3-probe-build/branch_dense /usr/local/bin/branch_dense
COPY c3-probe-build/dual_read_stream /usr/local/bin/dual_read_stream
COPY c3-probe-build/probe-manifest.txt /usr/share/c3/probe-manifest.txt
COPY c3-probe-build/probe-disassembly.txt /usr/share/c3/probe-disassembly.txt
COPY c3-probe-build/probe-symbols.txt /usr/share/c3/probe-symbols.txt
