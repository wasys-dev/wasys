#!/bin/sh
# SPDX-License-Identifier: MIT
# Guest sampler for Z2 W525: runs node -r /tmp/trace-npm.cjs npm-cli.js -v with 10s /proc + V8 RWX/RX map sampling.
CAP="${1:-180}"
MODE="${2:-default}"
NPM_CLI="$(readlink -f /usr/local/bin/npm)"
if [ "$MODE" = "jitless" ]; then
  FLAGS="--jitless"
else
  FLAGS=""
fi
echo "[SAMPLE_START mode=$MODE cap=${CAP}s flags=$FLAGS npm=$NPM_CLI]"
# shellcheck disable=SC2086
node $FLAGS -r /tmp/trace-npm.cjs "$NPM_CLI" -v &
P=$!
echo "[SAMPLE_PID pid=$P]"
EL=0
while [ "$EL" -lt "$CAP" ]; do
  kill -0 "$P" 2>/dev/null || break
  sleep 10
  EL=$((EL + 10))
  if [ -r "/proc/$P/stat" ]; then
    ST=$(awk '{print "st="$3" u="$14" s="$15" minflt="$10" thr="$20}' "/proc/$P/stat" 2>/dev/null)
    RSS=$(awk '/^VmRSS:/{print $2}' "/proc/$P/status" 2>/dev/null)
    VSZ=$(awk '/^VmSize:/{print $2}' "/proc/$P/status" 2>/dev/null)
    MAPS=$(awk '
      {
        split($1, a, "-");
        # Convert hex start/end via awk strtonum-free helper
        s=0; e=0;
        for(i=1;i<=length(a[1]);i++){c=index("0123456789abcdef",substr(tolower(a[1]),i,1))-1; s=s*16+c}
        for(i=1;i<=length(a[2]);i++){c=index("0123456789abcdef",substr(tolower(a[2]),i,1))-1; e=e*16+c}
        sz=(e-s);
        if ($2=="rwxp" && NF<6) { rwx_n++; rwx_b+=sz }
        if ($2=="r-xp" && NF<6) { arx_n++; arx_b+=sz }
        if ($2=="--xp" && NF<6) { axo_n++; axo_b+=sz }
      }
      END { printf "anon_rwx=%d:%.2fMiB anon_rx=%d:%.2fMiB anon_xo=%d:%.2fMiB", rwx_n+0, (rwx_b+0)/1048576, arx_n+0, (arx_b+0)/1048576, axo_n+0, (axo_b+0)/1048576 }
    ' "/proc/$P/maps" 2>/dev/null)
    echo "[PROC t=${EL}s $ST rss_kb=${RSS:-0} vsz_kb=${VSZ:-0} $MAPS]"
  fi
done
if kill -0 "$P" 2>/dev/null; then
  echo "[SAMPLE_CAP_KILL pid=$P t=${EL}s]"
  kill -9 "$P" 2>/dev/null || true
fi
wait "$P"
R=$?
echo "[SAMPLE_END mode=$MODE rc=$R t=${EL}s]"
exit "$R"
