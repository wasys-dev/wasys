#!/bin/sh
# SPDX-License-Identifier: MIT
set -eu
gcc_version=$(gcc -dumpfullversion)
printf 'C3_GCC_VERSION=%s\n' "$gcc_version"
printf 'C3_PHASE|gcc15|startup_complete\n'
printf 'C3_PHASE|gcc15|compile_begin\n'
gcc -O2 -pthread -std=c11 -msse2 -mfpmath=sse -Wall -Wextra -Werror \
  /opt/c3/app-bottleneck-gcc.c -o /tmp/c3-app-bottleneck-gcc
printf 'C3_PHASE|gcc15|compile_complete\n'
printf 'C3_PHASE|gcc15|run_begin\n'
/tmp/c3-app-bottleneck-gcc
printf 'C3_PHASE|gcc15|run_complete\n'
