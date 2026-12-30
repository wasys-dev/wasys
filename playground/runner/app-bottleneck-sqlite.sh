#!/bin/sh
# SPDX-License-Identifier: MIT
set -eu
rm -f /tmp/c3-app.sqlite
sqlite3 -batch /tmp/c3-app.sqlite </opt/c3/app-bottleneck-sqlite.sql &
dbpid=$!
maps_captured=0
while kill -0 "$dbpid" 2>/dev/null; do
  if [ -r "/proc/$dbpid/maps" ]; then
    while IFS= read -r line; do
      printf 'C3_MAP_TEXT|sqlite3|%s|%s\n' "$dbpid" "$line"
    done <"/proc/$dbpid/maps"
    maps_captured=1
    break
  fi
done
wait "$dbpid"
test "$maps_captured" = 1
