#!/bin/sh
# SPDX-License-Identifier: MIT
set -eu
dbpid_file=/tmp/c3-sqlite-memory.pid
sqlite3 -batch :memory: </opt/c3/app-bottleneck-sqlite-memory.sql &
dbpid=$!
printf '%s\n' "$dbpid" >"$dbpid_file"
maps_captured=0
while kill -0 "$dbpid" 2>/dev/null; do
  if [ -r "/proc/$dbpid/maps" ]; then
    while IFS= read -r line; do
      printf 'C3_MAP_TEXT|sqlite3_memory|%s|%s\n' "$dbpid" "$line"
    done <"/proc/$dbpid/maps"
    maps_captured=1
    break
  fi
done
wait "$dbpid"
rm -f "$dbpid_file"
test "$maps_captured" = 1
printf 'C3_PHASE|sqlite3|shutdown_complete\n'
