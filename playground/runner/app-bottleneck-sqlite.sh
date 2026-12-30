#!/bin/sh
# SPDX-License-Identifier: MIT
set -eu
rm -f /tmp/c3-app.sqlite
trace_prefix=/tmp/c3-sqlite-strace
if [ "${C3_SYSCALL_TRACE:-0}" = 1 ]; then
  rm -f "$trace_prefix".*
  strace -ff -o "$trace_prefix" -e trace=execve,exit_group,clone,clone3,fork,vfork,mmap,munmap,mprotect,mremap,brk \
    sqlite3 -batch /tmp/c3-app.sqlite </opt/c3/app-bottleneck-sqlite.sql &
else
  sqlite3 -batch /tmp/c3-app.sqlite </opt/c3/app-bottleneck-sqlite.sql &
fi
dbpid=$!
maps_captured=0
while kill -0 "$dbpid" 2>/dev/null; do
  map_pid=$dbpid
  if [ "${C3_SYSCALL_TRACE:-0}" = 1 ]; then
    for children in /proc/"$dbpid"/task/*/children; do
      if [ -r "$children" ]; then
        IFS= read -r child_pids <"$children" || true
        for child_pid in $child_pids; do map_pid=$child_pid; break; done
      fi
    done
  fi
  if [ -r "/proc/$map_pid/maps" ]; then
    while IFS= read -r line; do
      printf 'C3_MAP_TEXT|sqlite3|%s|%s\n' "$map_pid" "$line"
    done <"/proc/$map_pid/maps"
    maps_captured=1
    break
  fi
done
wait "$dbpid"
test "$maps_captured" = 1
if [ "${C3_SYSCALL_TRACE:-0}" = 1 ]; then
  for trace_file in "$trace_prefix".*; do
    [ -f "$trace_file" ] || continue
    trace_pid=${trace_file##*.}
    awk -v pid="$trace_pid" '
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
        printf "C3_SYSCALL|sqlite3|pid=%s|execve=%d|exit_group=%d|exited=%d|clone=%d|fork=%d|vfork=%d|mmap=%d|mmap_anon=%d|mmap_fixed=%d|mmap_exec=%d|mmap_write=%d|mmap_failed=%d|munmap=%d|munmap_failed=%d|mprotect=%d|mprotect_exec=%d|mprotect_write=%d|mprotect_failed=%d|mremap=%d|mremap_failed=%d|brk=%d|brk_failed=%d|first_exec=%s\n",
          pid, execve, exit_group, exited, clone, fork, vfork, mmap, mmap_anon, mmap_fixed, mmap_exec, mmap_write,
          mmap_failed, munmap, munmap_failed, mprotect, mprotect_exec, mprotect_write, mprotect_failed,
          mremap, mremap_failed, brk, brk_failed, first_exec
      }
    ' "$trace_file"
  done
fi
printf 'C3_PHASE|sqlite3|shutdown_complete\n'
