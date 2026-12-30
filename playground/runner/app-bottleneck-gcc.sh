#!/bin/sh
# SPDX-License-Identifier: MIT
set -eu
trace_syscalls=${C3_SYSCALL_TRACE:-0}
case "$trace_syscalls" in 0|1) ;; *) echo "Invalid C3_SYSCALL_TRACE value" >&2; exit 2 ;; esac
trace_prefix=/tmp/c3-gcc-strace
trace_rows() {
  phase_name=$1
  prefix=$2
  for trace_file in "$prefix".*; do
    [ -f "$trace_file" ] || continue
    trace_pid=${trace_file##*.}
    awk -v phase="$phase_name" -v pid="$trace_pid" '
      /execve\(/ { execve++; if (first_exec == "") first_exec = substr($0, 1, 320) }
      /exit_group\(/ { exit_group++ }
      /\+\+\+ exited with / { exited++ }
      /clone3?\(/ { clone++ }
      /fork\(/ { fork++ }
      /vfork\(/ { vfork++ }
      /mmap\(/ {
        mmap++
        if ($0 ~ /MAP_ANONYMOUS/) mmap_anon++
        if ($0 ~ /MAP_FIXED/) mmap_fixed++
        if ($0 ~ /PROT_EXEC/) mmap_exec++
        if ($0 ~ /PROT_WRITE/) mmap_write++
        if ($0 ~ / = -1 /) mmap_failed++
      }
      /munmap\(/ { munmap++; if ($0 ~ / = -1 /) munmap_failed++ }
      /mprotect\(/ {
        mprotect++
        if ($0 ~ /PROT_EXEC/) mprotect_exec++
        if ($0 ~ /PROT_WRITE/) mprotect_write++
        if ($0 ~ / = -1 /) mprotect_failed++
      }
      /mremap\(/ { mremap++; if ($0 ~ / = -1 /) mremap_failed++ }
      /brk\(/ { brk++; if ($0 ~ / = -1 /) brk_failed++ }
      END {
        printf "C3_SYSCALL|%s|pid=%s|execve=%d|exit_group=%d|exited=%d|clone=%d|fork=%d|vfork=%d|mmap=%d|mmap_anon=%d|mmap_fixed=%d|mmap_exec=%d|mmap_write=%d|mmap_failed=%d|munmap=%d|munmap_failed=%d|mprotect=%d|mprotect_exec=%d|mprotect_write=%d|mprotect_failed=%d|mremap=%d|mremap_failed=%d|brk=%d|brk_failed=%d|first_exec=%s\n",
          phase, pid, execve, exit_group, exited, clone, fork, vfork, mmap, mmap_anon, mmap_fixed, mmap_exec, mmap_write,
          mmap_failed, munmap, munmap_failed, mprotect, mprotect_exec, mprotect_write, mprotect_failed,
          mremap, mremap_failed, brk, brk_failed, first_exec
      }
    ' "$trace_file"
  done
}
printf 'C3_PHASE|gcc15|startup_complete\n'
printf 'C3_PHASE|gcc15|driver_discovery_begin\n'
gcc_version=$(gcc -dumpfullversion)
printf 'C3_GCC_VERSION=%s\n' "$gcc_version"
gcc -dumpmachine >/tmp/c3-gcc-target
printf 'C3_GCC_TARGET=%s\n' "$(cat /tmp/c3-gcc-target)"
printf 'C3_PHASE|gcc15|driver_discovery_complete\n'
printf 'C3_PHASE|gcc15|compile_begin\n'
if [ "$trace_syscalls" = 1 ]; then
  rm -f "$trace_prefix".*
  strace -ff -o "$trace_prefix" -e trace=execve,exit_group,clone,clone3,fork,vfork,mmap,munmap,mprotect,mremap,brk \
    gcc -v -O2 -pthread -std=c11 -msse2 -mfpmath=sse -Wall -Wextra -Werror \
      /opt/c3/app-bottleneck-gcc.c -o /tmp/c3-app-bottleneck-gcc 2>/tmp/c3-gcc-verbose.log
else
  gcc -O2 -pthread -std=c11 -msse2 -mfpmath=sse -Wall -Wextra -Werror \
    /opt/c3/app-bottleneck-gcc.c -o /tmp/c3-app-bottleneck-gcc
fi
printf 'C3_PHASE|gcc15|compile_complete\n'
if [ "$trace_syscalls" = 1 ]; then trace_rows gcc15_compile "$trace_prefix"; fi
printf 'C3_PHASE|gcc15|run_begin\n'
if [ "$trace_syscalls" = 1 ]; then
  trace_prefix=/tmp/c3-gcc-run-strace
  rm -f "$trace_prefix".*
  strace -ff -o "$trace_prefix" -e trace=execve,exit_group,clone,clone3,fork,vfork,mmap,munmap,mprotect,mremap,brk \
    /tmp/c3-app-bottleneck-gcc
else
  /tmp/c3-app-bottleneck-gcc
fi
printf 'C3_PHASE|gcc15|run_complete\n'
if [ "$trace_syscalls" = 1 ]; then trace_rows gcc15_run "$trace_prefix"; fi
