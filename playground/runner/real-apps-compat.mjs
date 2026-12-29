// SPDX-License-Identifier: MIT
// Functional Alpine application sweep against the pinned Wafex preview.
import { chromium } from 'playwright-core';
import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import registry from '../registry.mjs';

const compiler = process.env.PREVIEW_DIGEST;
assert.match(compiler ?? '', /^[a-f0-9]{64}$/, 'pinned Wafex compiler digest');
const imageMapPath = process.env.C3_IMAGE_MAP_PATH;
assert.ok(imageMapPath, 'ephemeral Actions-built OCI image map');
const imageMap = JSON.parse(await readFile(imageMapPath, 'utf8'));
assert.deepEqual(Object.keys(imageMap).sort(), ['c3-b4-media', 'c3-b4-php', 'c3-b4-tools']);
for (const imageInfo of Object.values(imageMap)) {
  assert.match(imageInfo.manifestDigest, /^sha256:[a-f0-9]{64}$/);
  assert.match(imageInfo.archiveSha256, /^[a-f0-9]{64}$/);
  assert.ok(imageInfo.compressedLayerBytes > 0 && imageInfo.compressedLayerBytes < 104857600);
}
const outputDir = 'real-apps-compat-results';
await mkdir(outputDir, { recursive: true });

const webBody = 'C3 nginx loopback ok';
const webBodySha256 = createHash('sha256').update(webBody).digest('hex');
const deterministicPayload = Buffer.alloc(256 * 1024);
for (let index = 0; index < deterministicPayload.length; index++) deterministicPayload[index] = index % 256;
const deterministicPayloadSha256 = createHash('sha256').update(deterministicPayload).digest('hex');

const scripts = {
  openssl: String.raw`set -eu
sha256=$(printf abc | openssl dgst -sha256 | awk '{print $NF}')
sha512=$(printf abc | openssl dgst -sha512 | awk '{print $NF}')
version=$(openssl version | awk '{print $2}')
test "$sha256" = ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad
test "$sha512" = ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f
printf 'C3 OpenSSL signing payload\n' >/tmp/c3-message
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out /tmp/c3-rsa.pem 2>/tmp/c3-keygen.log
openssl pkey -in /tmp/c3-rsa.pem -pubout -out /tmp/c3-rsa-public.pem
openssl dgst -sha256 -sign /tmp/c3-rsa.pem -out /tmp/c3-signature /tmp/c3-message
verified=$(openssl dgst -sha256 -verify /tmp/c3-rsa-public.pem -signature /tmp/c3-signature /tmp/c3-message)
test "$verified" = 'Verified OK'
echo "OPENSSL_OK version=$version sha256=$sha256 sha512=$sha512 rsa=verified"`,
  sqlite: String.raw`set -eu
sqlite3 /tmp/c3-app.db <<'SQL'
PRAGMA foreign_keys=ON;
CREATE TABLE departments(id INTEGER PRIMARY KEY, name TEXT NOT NULL);
INSERT INTO departments VALUES (0,'d0'),(1,'d1'),(2,'d2'),(3,'d3'),(4,'d4');
CREATE TABLE entries(id INTEGER PRIMARY KEY, dept_id INTEGER NOT NULL REFERENCES departments(id), amount INTEGER NOT NULL);
WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<500)
INSERT INTO entries SELECT x, x%5, x*3 FROM seq;
CREATE INDEX entries_dept_amount ON entries(dept_id, amount);
SQL
aggregate=$(sqlite3 -batch -noheader /tmp/c3-app.db "SELECT count(*)||'|'||sum(amount) FROM entries;")
test "$aggregate" = '500|375750'
groups=$(sqlite3 -batch -noheader /tmp/c3-app.db "SELECT d.id||':'||count(e.id)||':'||sum(e.amount) FROM departments d JOIN entries e ON e.dept_id=d.id GROUP BY d.id ORDER BY d.id;")
expected=$(printf '0:100:75750\n1:100:74550\n2:100:74850\n3:100:75150\n4:100:75450')
test "$groups" = "$expected"
sqlite3 -batch -noheader /tmp/c3-app.db 'BEGIN; INSERT INTO entries VALUES(501,0,1503); ROLLBACK;'
test "$(sqlite3 -batch -noheader /tmp/c3-app.db 'SELECT count(*) FROM entries;')" = 500
integrity=$(sqlite3 -batch -noheader /tmp/c3-app.db 'PRAGMA integrity_check;')
test "$integrity" = ok
version=$(sqlite3 --version | awk '{print $1}')
echo "SQLITE_OK version=$version rows=500 sum=375750 groups=5 rollback=ok integrity=$integrity"`,
  git: String.raw`set -eu
mkdir -p /tmp/c3-git && cd /tmp/c3-git
git init -q
git config user.name 'C3 CI'
git config user.email c3-ci@example.invalid
printf 'alpha\n' > data.txt
git add data.txt
git commit -qm 'initial record'
printf 'beta\n' >> data.txt
git diff --check
git add data.txt
git commit -qm 'append second record'
test "$(git rev-list --count HEAD)" = 2
test "$(git log -2 --format=%s | tr '\n' '|')" = 'append second record|initial record|'
git diff HEAD^ HEAD -- data.txt | grep -q '^+beta$'
git gc --prune=now >/tmp/c3-gc.log 2>&1
git fsck --full --no-reflogs >/tmp/c3-fsck.log 2>&1
test ! -s /tmp/c3-fsck.log
version=$(git --version | awk '{print $3}')
echo "GIT_OK version=$version commits=2 diff=verified gc=ok fsck=ok"`,
  ruby: String.raw`set -eu
ruby - <<'RUBY'
require 'json'
require 'zlib'
require 'openssl'
require 'digest'
require 'ripper'
require 'thread'
raise 'sha256' unless Digest::SHA256.hexdigest('abc') == 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
hmac = OpenSSL::HMAC.hexdigest('SHA256', "\x0b".b * 20, 'Hi There')
raise 'hmac' unless hmac == 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7'
payload = 'Ruby OpenSSL GCM roundtrip payload'
key = 'k' * 32
iv = 'i' * 12
enc = OpenSSL::Cipher.new('aes-256-gcm')
enc.encrypt
enc.key = key
enc.iv = iv
ciphertext = enc.update(payload) + enc.final
tag = enc.auth_tag
dec = OpenSSL::Cipher.new('aes-256-gcm')
dec.decrypt
dec.key = key
dec.iv = iv
dec.auth_tag = tag
raise 'gcm' unless dec.update(ciphertext) + dec.final == payload
json = JSON.generate({'items' => [1, 2, 3], 'ok' => true})
raise 'json' unless JSON.parse(json) == {'items' => [1, 2, 3], 'ok' => true}
compressed = Zlib::Deflate.deflate(payload * 20)
raise 'zlib' unless Zlib::Inflate.inflate(compressed) == payload * 20
raise 'ripper' unless Ripper.sexp("answer = 42\n")
thread_sum = 4.times.map { |n| Thread.new { (n * 1000...((n + 1) * 1000)).sum } }.map(&:value).sum
raise 'threads' unless thread_sum == 7_998_000
fiber = Fiber.new { Fiber.yield(:ready); :done }
raise 'fiber yield' unless fiber.resume == :ready
raise 'fiber result' unless fiber.resume == :done
puts "RUBY_OK version=#{RUBY_VERSION} sha256=verified hmac=verified gcm=roundtrip json=roundtrip zlib=roundtrip thread=#{thread_sum} fiber=done ripper=ok"
RUBY`,
  perl: String.raw`set -eu
perl -MDigest::SHA=sha256_hex -e '
use integer;
my $sum = 0;
$sum += $_ * $_ for 0 .. 99999;
my $sha = sha256_hex("abc");
die "wrong result\n" unless $sum == 333328333350000 && $sha eq "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
printf "PERL_OK version=%s sum=%d sha256=verified\n", $^V, $sum;
'`,
  redis: String.raw`set -eu
rm -f /tmp/c3-redis.rdb /tmp/c3-redis.pid
: >/tmp/c3-redis.log
: >/tmp/c3-redis-ready.log
: >/tmp/c3-redis-stop.log
redis_started=0
cleanup() {
  status=$?
  trap - EXIT
  set +e
  stop_status=0
  if [ "$redis_started" -eq 1 ]; then
    redis-cli shutdown nosave >/tmp/c3-redis-stop.log 2>&1
    stop_status=$?
    stopped=0
    for attempt in $(seq 1 100); do
      if [ ! -e /tmp/c3-redis.pid ] && ! redis-cli ping >>/tmp/c3-redis-stop.log 2>&1; then
        stopped=1
        break
      fi
      echo "REDIS_STOP_PENDING attempt=$attempt" >>/tmp/c3-redis-stop.log
    done
    if [ "$stopped" -ne 1 ]; then stop_status=1; fi
  fi
  echo REDIS_DAEMON_LOG_BEGIN
  cat /tmp/c3-redis-ready.log /tmp/c3-redis-stop.log /tmp/c3-redis.log 2>/dev/null
  echo REDIS_DAEMON_LOG_END
  if [ "$status" -eq 0 ] && [ "$stop_status" -eq 0 ]; then
    version=$(redis-server --version | awk '{sub(/^v=/, "", $3); print $3}')
    echo "REDIS_OK version=$version setget=verified mset=verified incr=2 save=verified stopped=clean"
  else
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT
redis-server --daemonize yes --port 6379 --bind 127.0.0.1 --dir /tmp --dbfilename c3-redis.rdb --save '' --appendonly no --pidfile /tmp/c3-redis.pid --logfile /tmp/c3-redis.log
redis_started=1
ready=0
for attempt in $(seq 1 100); do
  if redis-cli ping >>/tmp/c3-redis-ready.log 2>&1; then
    echo "REDIS_READY attempt=$attempt PING=PONG" >>/tmp/c3-redis-ready.log
    ready=1
    break
  fi
  echo "REDIS_NOT_READY attempt=$attempt" >>/tmp/c3-redis-ready.log
done
test "$ready" = 1
redis-cli set c3:key value >/dev/null
test "$(redis-cli get c3:key)" = value
redis-cli mset c3:a 10 c3:b 20 c3:c 30 >/dev/null
mvalues=$(redis-cli mget c3:a c3:b c3:c | tr '\n' '|')
test "$mvalues" = '10|20|30|'
test "$(redis-cli incr c3:counter)" = 1
test "$(redis-cli incr c3:counter)" = 2
redis-cli save >/dev/null
test -s /tmp/c3-redis.rdb
echo REDIS_COMMANDS_OK`,
  postgres: String.raw`set -eu
mkdir -p /tmp/c3-pgdata
chown postgres:postgres /tmp/c3-pgdata
: >/tmp/c3-pg-init.log
: >/tmp/c3-pg-start.log
: >/tmp/c3-pg-ready.log
: >/tmp/c3-pg-stop.log
pg_started=0
cleanup() {
  status=$?
  trap - EXIT
  set +e
  stop_status=0
  if [ "$pg_started" -eq 1 ]; then
    su postgres -s /bin/sh -c 'pg_ctl -D /tmp/c3-pgdata -m fast -w stop' >/tmp/c3-pg-stop.log 2>&1
    stop_status=$?
  fi
  echo POSTGRES_DAEMON_LOG_BEGIN
  cat /tmp/c3-pg-init.log /tmp/c3-pg-start.log /tmp/c3-pg-ready.log /tmp/c3-pg-stop.log /tmp/c3-pg-server.log /tmp/c3-pg-query.log 2>/dev/null
  echo POSTGRES_DAEMON_LOG_END
  if [ "$status" -eq 0 ] && [ "$stop_status" -eq 0 ]; then
    version=$(pg_ctl --version | awk '{print $NF}')
    echo "POSTGRES_OK version=$version rows=200 sum=140700 join=grouped rollback=ok stopped=clean"
  else
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT
su postgres -s /bin/sh -c 'initdb -D /tmp/c3-pgdata --auth=trust --no-locale' >/tmp/c3-pg-init.log 2>&1
su postgres -s /bin/sh -c "pg_ctl -D /tmp/c3-pgdata -l /tmp/c3-pg-server.log -o '-h 127.0.0.1 -p 55432 -c shared_buffers=16MB -c unix_socket_directories=/tmp' start" >/tmp/c3-pg-start.log 2>&1
pg_started=1
ready=0
for attempt in $(seq 1 100); do
  if su postgres -s /bin/sh -c 'pg_isready -h 127.0.0.1 -p 55432' >>/tmp/c3-pg-ready.log 2>&1; then
    echo "PG_READY attempt=$attempt" >>/tmp/c3-pg-ready.log
    ready=1
    break
  fi
  echo "PG_NOT_READY attempt=$attempt" >>/tmp/c3-pg-ready.log
done
test "$ready" = 1
su postgres -s /bin/sh -c "psql -h 127.0.0.1 -p 55432 -d postgres -v ON_ERROR_STOP=1 -qAt" >/tmp/c3-pg-query.log <<'SQL'
CREATE TABLE departments(id INTEGER PRIMARY KEY, name TEXT NOT NULL);
INSERT INTO departments SELECT id, 'department-' || id FROM generate_series(1,5) AS g(id);
CREATE TABLE accounts(id INTEGER PRIMARY KEY, department_id INTEGER NOT NULL REFERENCES departments(id), amount INTEGER NOT NULL);
INSERT INTO accounts SELECT id, ((id - 1) % 5) + 1, id * 7 FROM generate_series(1,200) AS g(id);
CREATE INDEX accounts_department_amount ON accounts(department_id, amount);
SELECT d.id || ':' || count(*) || ':' || sum(a.amount) FROM accounts a JOIN departments d ON d.id = a.department_id GROUP BY d.id ORDER BY d.id;
SELECT count(*) || '|' || sum(a.amount) FROM accounts a JOIN departments d ON d.id = a.department_id;
BEGIN;
INSERT INTO accounts VALUES (201, 1, 1407);
ROLLBACK;
SELECT count(*) || '|' || sum(amount) FROM accounts;
SQL
expected=$(printf '1:40:27580\n2:40:27860\n3:40:28140\n4:40:28420\n5:40:28700\n200|140700\n200|140700')
test "$(cat /tmp/c3-pg-query.log)" = "$expected"
echo POSTGRES_QUERY_OK`,
  nginx: String.raw`set -eu
mkdir -p /tmp/c3-nginx/logs /tmp/c3-nginx-client /tmp/c3-nginx-proxy /tmp/c3-nginx-fastcgi /tmp/c3-nginx-uwsgi /tmp/c3-nginx-scgi
cat >/tmp/c3-nginx.conf <<'NGINX'
pid /tmp/c3-nginx.pid;
error_log /tmp/c3-nginx-error.log notice;
events { worker_connections 64; }
http {
  access_log /tmp/c3-nginx-access.log;
  client_body_temp_path /tmp/c3-nginx-client;
  proxy_temp_path /tmp/c3-nginx-proxy;
  fastcgi_temp_path /tmp/c3-nginx-fastcgi;
  uwsgi_temp_path /tmp/c3-nginx-uwsgi;
  scgi_temp_path /tmp/c3-nginx-scgi;
  server {
    listen 127.0.0.1:18080;
    location = /health {
      default_type text/plain;
      return 200 'C3 nginx loopback ok';
    }
  }
}
NGINX
: >/tmp/c3-nginx-error.log
: >/tmp/c3-nginx-access.log
: >/tmp/c3-nginx-ready.log
: >/tmp/c3-nginx-stop.log
nginx_started=0
cleanup() {
  status=$?
  trap - EXIT
  set +e
  stop_status=0
  if [ "$nginx_started" -eq 1 ]; then
    nginx -s quit -p /tmp/c3-nginx -c /tmp/c3-nginx.conf >/tmp/c3-nginx-stop.log 2>&1
    stop_status=$?
    stopped=0
    for attempt in $(seq 1 100); do
      if [ ! -e /tmp/c3-nginx.pid ] &&
         ! curl --fail --silent --connect-timeout 1 --max-time 2 http://127.0.0.1:18080/health >/dev/null 2>>/tmp/c3-nginx-stop.log; then
        stopped=1
        break
      fi
      echo "NGINX_STOP_PENDING attempt=$attempt" >>/tmp/c3-nginx-stop.log
    done
    if [ "$stopped" -ne 1 ]; then stop_status=1; fi
  fi
  echo NGINX_DAEMON_LOG_BEGIN
  cat /tmp/c3-nginx-ready.log /tmp/c3-nginx-stop.log /tmp/c3-nginx-access.log /tmp/c3-nginx-error.log 2>/dev/null
  echo NGINX_DAEMON_LOG_END
  if [ "$status" -eq 0 ] && [ "$stop_status" -eq 0 ]; then
    version=$(nginx -v 2>&1 | sed 's|.*/||')
    echo "NGINX_OK version=$version body_sha256=$C3_EXPECTED_WEB_SHA256 body=verified stopped=clean"
  else
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT
nginx -p /tmp/c3-nginx -c /tmp/c3-nginx.conf
nginx_started=1
ready=0
for attempt in $(seq 1 100); do
  if curl --fail --silent --show-error --connect-timeout 1 --max-time 2 http://127.0.0.1:18080/health >/tmp/c3-nginx-body 2>>/tmp/c3-nginx-curl.err; then
    echo "HTTP_READY attempt=$attempt" >>/tmp/c3-nginx-ready.log
    ready=1
    break
  fi
  echo "HTTP_NOT_READY attempt=$attempt" >>/tmp/c3-nginx-ready.log
done
cat /tmp/c3-nginx-curl.err >>/tmp/c3-nginx-ready.log
test "$ready" = 1
body=$(cat /tmp/c3-nginx-body)
test "$body" = 'C3 nginx loopback ok'
body_sha=$(printf '%s' "$body" | sha256sum | awk '{print $1}')
test "$body_sha" = "$C3_EXPECTED_WEB_SHA256"
echo "NGINX_HTTP_OK body=$body sha256=$body_sha"`,
  compression: String.raw`set -eu
awk 'BEGIN { for (r=0; r<1024; r++) for (i=0; i<256; i++) printf "%c", i }' >/tmp/c3-payload.bin
test "$(wc -c </tmp/c3-payload.bin | tr -d ' ')" = 262144
payload_sha=$(sha256sum /tmp/c3-payload.bin | awk '{print $1}')
test "$payload_sha" = "$C3_EXPECTED_PAYLOAD_SHA256"
zstd -q -c /tmp/c3-payload.bin >/tmp/c3-payload.zst
zstd -q -d -c /tmp/c3-payload.zst >/tmp/c3-payload.zstd.out
xz -c /tmp/c3-payload.bin >/tmp/c3-payload.xz
xz -dc /tmp/c3-payload.xz >/tmp/c3-payload.xz.out
bzip2 -c /tmp/c3-payload.bin >/tmp/c3-payload.bz2
bzip2 -dc /tmp/c3-payload.bz2 >/tmp/c3-payload.bz2.out
cmp /tmp/c3-payload.bin /tmp/c3-payload.zstd.out
cmp /tmp/c3-payload.bin /tmp/c3-payload.xz.out
cmp /tmp/c3-payload.bin /tmp/c3-payload.bz2.out
echo "COMPRESSION_OK bytes=262144 sha256=$payload_sha zstd=roundtrip xz=roundtrip bzip2=roundtrip"`,
  'lua-jq': String.raw`set -eu
lua5.4 - <<'LUA'
local values = {7, 14, 21}
local total = 0
for _, value in ipairs(values) do total = total + value end
local co = coroutine.create(function() coroutine.yield('ready'); return total end)
local ok1, state = coroutine.resume(co)
local ok2, result = coroutine.resume(co)
assert(ok1 and ok2 and state == 'ready' and result == 42)
assert(math.sqrt(144) == 12)
print('LUA_OK version=' .. _VERSION .. ' table=' .. total .. ' coroutine=' .. state .. '/done')
LUA
jq_result=$(printf '%s\n' '{"rows":[{"amount":7},{"amount":14},{"amount":21}]}' | jq -er '[.rows[].amount] | "count=\(length) sum=\(add) first=\(.[0])"')
test "$jq_result" = 'count=3 sum=42 first=7'
echo "JQ_OK $jq_result"`,
  gcc: String.raw`set -eu
cat >/tmp/c3-stress.c <<'C'
#define _GNU_SOURCE
#include <pthread.h>
#include <stdatomic.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <unistd.h>

#define THREADS 4
#define ITERATIONS 10000
static _Atomic uint64_t fetched;
static _Atomic uint64_t compare_exchanged;
static volatile sig_atomic_t signals_seen;

static void signal_handler(int signal_number) {
  if (signal_number == SIGUSR1) signals_seen++;
}

static void *worker(void *unused) {
  (void)unused;
  for (unsigned i = 0; i < ITERATIONS; ++i) {
    atomic_fetch_add_explicit(&fetched, 1, memory_order_relaxed);
    uint64_t current = atomic_load_explicit(&compare_exchanged, memory_order_relaxed);
    while (!atomic_compare_exchange_weak_explicit(&compare_exchanged, &current, current + 1,
                                                   memory_order_relaxed, memory_order_relaxed)) {}
  }
  return NULL;
}

static int compare_ints(const void *left, const void *right) {
  int a = *(const int *)left;
  int b = *(const int *)right;
  return (a > b) - (a < b);
}

int main(void) {
  pthread_t threads[THREADS];
  for (unsigned i = 0; i < THREADS; ++i) if (pthread_create(&threads[i], NULL, worker, NULL) != 0) return 2;
  for (unsigned i = 0; i < THREADS; ++i) if (pthread_join(threads[i], NULL) != 0) return 3;
  if (atomic_load(&fetched) != THREADS * ITERATIONS || atomic_load(&compare_exchanged) != THREADS * ITERATIONS) return 4;

  struct sigaction action = {0};
  action.sa_handler = signal_handler;
  sigemptyset(&action.sa_mask);
  if (sigaction(SIGUSR1, &action, NULL) != 0 || raise(SIGUSR1) != 0 || signals_seen != 1) return 5;

  long page_size = sysconf(_SC_PAGESIZE);
  unsigned char *page = mmap(NULL, (size_t)page_size, PROT_READ | PROT_WRITE,
                             MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (page == MAP_FAILED) return 6;
  page[0] = 7;
  if (mprotect(page, (size_t)page_size, PROT_READ) != 0 || page[0] != 7) return 7;
  if (mprotect(page, (size_t)page_size, PROT_READ | PROT_WRITE) != 0) return 8;
  page[0] = 11;
  if (page[0] != 11 || munmap(page, (size_t)page_size) != 0) return 9;

  int values[100];
  for (int i = 0; i < 100; ++i) values[i] = 100 - i;
  qsort(values, 100, sizeof(values[0]), compare_ints);
  int sorted_sum = 0;
  for (int i = 0; i < 100; ++i) {
    if (values[i] != i + 1) return 10;
    sorted_sum += values[i];
  }

  double left[8][8], right[8][8], product[8][8];
  for (int i = 0; i < 8; ++i) for (int j = 0; j < 8; ++j) {
    left[i][j] = (double)(i * 8 + j + 1);
    right[i][j] = i == j ? 1.0 : 0.0;
  }
  for (int i = 0; i < 8; ++i) for (int j = 0; j < 8; ++j) {
    double sum = 0.0;
    for (int k = 0; k < 8; ++k) sum += left[i][k] * right[k][j];
    product[i][j] = sum;
  }
  double checksum = 0.0;
  for (int i = 0; i < 8; ++i) for (int j = 0; j < 8; ++j) checksum += product[i][j];
  if (sorted_sum != 5050 || checksum != 2080.0) return 11;
  printf("GCC_OK threads=%llu cas=%llu signals=%d mmap=verified qsort=%d matrix=%.1f\n",
         (unsigned long long)atomic_load(&fetched),
         (unsigned long long)atomic_load(&compare_exchanged), (int)signals_seen, sorted_sum, checksum);
  return 0;
}
C
gcc -O2 -pthread -std=c11 -msse2 -mfpmath=sse -Wall -Wextra -Werror /tmp/c3-stress.c -o /tmp/c3-stress
/tmp/c3-stress`,
  ffmpeg: String.raw`set -eux
video_src='testsrc=size=96x64:rate=5:duration=2,format=yuv444p'
audio_src='sine=frequency=997:sample_rate=48000:duration=2'
ffmpeg -hide_banner -loglevel error -threads 1 -f lavfi -i "$video_src" -f lavfi -i "$audio_src" \
  -map 0:v:0 -map 1:a:0 -frames:v 10 -c:v ffv1 -level 3 -pix_fmt yuv444p -c:a flac -y /tmp/c3-media.mkv
ffmpeg -hide_banner -loglevel error -threads 1 -f lavfi -i "$video_src" -frames:v 10 \
  -pix_fmt yuv444p -f rawvideo -y /tmp/c3-video-source.yuv
ffmpeg -hide_banner -loglevel error -threads 1 -i /tmp/c3-media.mkv -map 0:v:0 -frames:v 10 \
  -pix_fmt yuv444p -f rawvideo -y /tmp/c3-video-decoded.yuv
video_source_sha=$(sha256sum /tmp/c3-video-source.yuv | awk '{print $1}')
video_decoded_sha=$(sha256sum /tmp/c3-video-decoded.yuv | awk '{print $1}')
test "$video_source_sha" = "$video_decoded_sha"
frames=$(ffprobe -v error -count_frames -select_streams v:0 -show_entries stream=nb_read_frames -of default=noprint_wrappers=1:nokey=1 /tmp/c3-media.mkv)
test "$frames" = 10
ffmpeg -hide_banner -loglevel error -threads 1 -f lavfi -i "$audio_src" -t 2 -map 0:a:0 -ac 1 -ar 48000 \
  -c:a pcm_s16le -f s16le -y /tmp/c3-audio-source.pcm
ffmpeg -hide_banner -loglevel error -threads 1 -i /tmp/c3-media.mkv -map 0:a:0 -ac 1 -ar 48000 \
  -c:a pcm_s16le -f s16le -y /tmp/c3-audio-decoded.pcm
audio_source_sha=$(sha256sum /tmp/c3-audio-source.pcm | awk '{print $1}')
audio_decoded_sha=$(sha256sum /tmp/c3-audio-decoded.pcm | awk '{print $1}')
test "$audio_source_sha" = "$audio_decoded_sha"
audio_bytes=$(wc -c </tmp/c3-audio-decoded.pcm | tr -d ' ')
test "$audio_bytes" = 192000
version=$(ffmpeg -version | awk 'NR==1 {print $3}')
echo "FFMPEG_OK version=$version frames=$frames video_sha256=$video_decoded_sha audio_samples=96000 audio_sha256=$audio_decoded_sha encode=ffv1/flac decode=lossless"`,
  php: String.raw`set -eu
php84 <<'PHP'
<?php
$expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
$sha = hash('sha256', 'abc');
if ($sha !== $expected) { throw new RuntimeException('sha256'); }
$json = json_encode(['rows' => [7, 14, 21], 'ok' => true], JSON_THROW_ON_ERROR);
$decoded = json_decode($json, true, 512, JSON_THROW_ON_ERROR);
if ($decoded !== ['rows' => [7, 14, 21], 'ok' => true]) { throw new RuntimeException('json'); }
$payload = str_repeat('PHP deterministic zlib payload ', 1024);
$compressed = gzdeflate($payload, 9);
if (gzinflate($compressed) !== $payload) { throw new RuntimeException('zlib'); }
if (preg_match('/^(wasys)-([0-9]{3})$/', 'wasys-169', $matches) !== 1 || $matches[2] !== '169') {
  throw new RuntimeException('pcre');
}
$pipes = [];
$process = proc_open([PHP_BINARY, '-r', 'fwrite(STDOUT, "child-ok"); exit(7);'],
  [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes);
if (!is_resource($process)) { throw new RuntimeException('proc_open'); }
fclose($pipes[0]);
$child = stream_get_contents($pipes[1]);
fclose($pipes[1]);
fclose($pipes[2]);
$childRc = proc_close($process);
if ($child !== 'child-ok' || $childRc !== 7) { throw new RuntimeException('proc_open result'); }
printf("PHP_OK version=%s sha256=verified json=roundtrip zlib=roundtrip pcre=verified proc=child-ok/7\n", PHP_VERSION);
PHP`,
  multiprocess: String.raw`set -eu
bc_sum=$(printf '%s\n' 'n=100000; n*(n+1)*(2*n+1)/6' | bc)
test "$bc_sum" = 333338333350000
mkdir -p /tmp/c3-multi
gawk 'BEGIN { for (i=1; i<=4096; i++) printf "%d:%d\n", i, i*i }' >/tmp/c3-multi/payload.txt
awk_sum=$(gawk -F: '{sum += $2} END {printf "%.0f", sum}' /tmp/c3-multi/payload.txt)
test "$awk_sum" = 22914881536
tar -C /tmp/c3-multi -cf /tmp/c3-payload.tar payload.txt
gzip -c /tmp/c3-payload.tar >/tmp/c3-payload.tar.gz
gzip -dc /tmp/c3-payload.tar.gz >/tmp/c3-payload-restored.tar
mkdir -p /tmp/c3-restored
tar -C /tmp/c3-restored -xf /tmp/c3-payload-restored.tar
cmp /tmp/c3-multi/payload.txt /tmp/c3-restored/payload.txt
payload_sha=$(sha256sum /tmp/c3-restored/payload.txt | awk '{print $1}')
test "$payload_sha" = "$(sha256sum /tmp/c3-multi/payload.txt | awk '{print $1}')"
pids=''
for worker in 1 2 3 4; do
  sh -c 'n=0; while [ "$n" -lt 10000 ]; do n=$((n + 1)); done; test "$n" -eq 10000' &
  pids="$pids $!"
done
for worker_pid in $pids; do wait "$worker_pid"; done
rm -f /tmp/c3-signal-ready /tmp/c3-signal-log
sh -c "trap 'echo SIGNAL_USR1; exit 23' USR1; : >/tmp/c3-signal-ready; while :; do :; done" >/tmp/c3-signal-log 2>&1 &
signal_pid=$!
ready=0
for attempt in $(seq 1 100000); do
  if [ -e /tmp/c3-signal-ready ]; then ready=1; break; fi
done
test "$ready" = 1
kill -USR1 "$signal_pid"
set +e
wait "$signal_pid"
signal_rc=$?
set -e
test "$signal_rc" = 23
grep -q '^SIGNAL_USR1$' /tmp/c3-signal-log
echo "MULTIPROCESS_OK bc=$bc_sum gawk=$awk_sum workers=4 signal=USR1/23 tar=gzip-roundtrip payload_sha256=$payload_sha"`,
};

const expectedMarkers = {
  openssl: /^OPENSSL_OK version=\S+ sha256=ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad sha512=ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f rsa=verified$/m,
  sqlite: /^SQLITE_OK version=\S+ rows=500 sum=375750 groups=5 rollback=ok integrity=ok$/m,
  git: /^GIT_OK version=\S+ commits=2 diff=verified gc=ok fsck=ok$/m,
  ruby: /^RUBY_OK version=\S+ sha256=verified hmac=verified gcm=roundtrip json=roundtrip zlib=roundtrip thread=7998000 fiber=done ripper=ok$/m,
  perl: /^PERL_OK version=\S+ sum=333328333350000 sha256=verified$/m,
  redis: /^REDIS_OK version=\S+ setget=verified mset=verified incr=2 save=verified stopped=clean$/m,
  postgres: /^POSTGRES_OK version=\S+ rows=200 sum=140700 join=grouped rollback=ok stopped=clean$/m,
  nginx: new RegExp(`^NGINX_OK version=\\S+ body_sha256=${webBodySha256} body=verified stopped=clean$`, 'm'),
  compression: new RegExp(`^COMPRESSION_OK bytes=262144 sha256=${deterministicPayloadSha256} zstd=roundtrip xz=roundtrip bzip2=roundtrip$`, 'm'),
  'lua-jq': /^LUA_OK version=Lua 5\.4 table=42 coroutine=ready\/done\nJQ_OK count=3 sum=42 first=7$/m,
  gcc: /^GCC_OK threads=40000 cas=40000 signals=1 mmap=verified qsort=5050 matrix=2080\.0$/m,
  ffmpeg: /^FFMPEG_OK version=\S+ frames=10 video_sha256=[a-f0-9]{64} audio_samples=96000 audio_sha256=[a-f0-9]{64} encode=ffv1\/flac decode=lossless$/m,
  php: /^PHP_OK version=\S+ sha256=verified json=roundtrip zlib=roundtrip pcre=verified proc=child-ok\/7$/m,
  multiprocess: /^MULTIPROCESS_OK bc=333338333350000 gawk=22914881536 workers=4 signal=USR1\/23 tar=gzip-roundtrip payload_sha256=[a-f0-9]{64}$/m,
};
const apps = ['ffmpeg', 'php', 'multiprocess'];
const appImages = {
  ffmpeg: 'c3-b4-media',
  php: 'c3-b4-php',
  multiprocess: 'c3-b4-tools',
};
const reportImages = Object.fromEntries(Object.entries(imageMap).map(([name, info]) => [name, {
  manifestDigest: info.manifestDigest,
  archiveSha256: info.archiveSha256,
  compressedLayerBytes: info.compressedLayerBytes,
}]));

const server = (await import('../server.mjs')).serve(0, async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const match = /^\/api\/oci\/library\/(c3-b4-media|c3-b4-php|c3-b4-tools)\/(manifests|blobs)\/([^/]+)$/.exec(url.pathname);
  if (match) {
    if (req.method !== 'GET' || req.headers['x-wasys-image'] !== '1' || url.search) {
      res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Invalid local OCI image request');
      return;
    }
    const [, imageName, kind, reference] = match;
    const imageInfo = imageMap[imageName];
    let file;
    let contentType;
    if (kind === 'manifests' && reference === 'latest') {
      file = join(imageInfo.dir, 'index.json');
      contentType = 'application/vnd.oci.image.index.v1+json';
    } else {
      const digest = /^sha256:([a-f0-9]{64})$/.exec(reference);
      if (!digest) {
        res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Invalid OCI digest');
        return;
      }
      file = join(imageInfo.dir, 'blobs', 'sha256', digest[1]);
      contentType = kind === 'manifests' ? 'application/vnd.oci.image.manifest.v1+json' : 'application/octet-stream';
    }
    try {
      const bytes = await readFile(file);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': bytes.length,
        'Cache-Control': 'no-store',
        'Cross-Origin-Resource-Policy': 'same-origin',
      }).end(bytes);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Missing local OCI object');
    }
    return;
  }
  const response = await registry.fetch(
    new Request('http://127.0.0.1:' + server.address().port + req.url, { headers: req.headers }),
    {},
    { waitUntil() {} },
  );
  res.writeHead(response.status, Object.fromEntries(response.headers));
  Readable.fromWeb(response.body).on('error', (error) => res.destroy(error)).pipe(res);
});
await once(server, 'listening');
const browser = await chromium.launch({ channel: 'chrome' });
const report = {
  wafexRunId: process.env.WAFEX_RUN_ID,
  wafexSource: process.env.WAFEX_SOURCE,
  compilerArtifactId: process.env.WAFEX_ARTIFACT_ID,
  compilerArtifactDigest: process.env.WAFEX_ARTIFACT_DIGEST,
  compilerSha256: compiler,
  images: reportImages,
  diagnosticArm: process.env.C3_DIAG_ARM ?? null,
  settings: { instructionLimit: 64, tailChaining: true, linkedMemo: 'enabled', aslr: 'unchanged', featureOverrides: [] },
  apps: [],
};

try {
  for (const app of apps) {
    const imageName = appImages[app];
    const imageRef = imageName + ':latest';
    const expectedImageDigest = imageMap[imageName].manifestDigest;
    const row = { app, imageRef, expectedImageDigest, resolvedImageDigest: null, pass: false, rc: null, arch: null, guestCleanExit: false, outputMarker: null, compilerResponses: [], shutdown: null };
    report.apps.push(row);
    const context = await browser.newContext();
    const page = await context.newPage();
    const startedAt = performance.now();
    let serial = '';
    const shutdowns = [];
    let shutdownResolve;
    const shutdownEvent = new Promise((resolve) => { shutdownResolve = resolve; });
    const responseChecks = [];
    await page.addInitScript(() => {
      window.serial = '';
      const NativeWorker = Worker;
      window.Worker = class extends NativeWorker {
        constructor(...args) {
          super(...args);
          this.addEventListener('message', ({ data }) => {
            if (data.type === 'output') window.serial += data.value.replaceAll('\r', '');
          });
        }
      };
    });
    page.on('console', (message) => {
      const value = message.text();
      if (value.startsWith('Image shutdown ')) {
        try {
          const shutdown = JSON.parse(value.slice(15));
          shutdowns.push(shutdown);
          shutdownResolve(shutdown);
        } catch {}
      }
    });
    page.on('response', (response) => {
      if (new URL(response.url()).pathname !== '/preview/' + compiler + '.wasm') return;
      responseChecks.push((async () => {
        assert.ok(response.ok(), 'pinned compiler HTTP response');
        const digest = createHash('sha256').update(await response.body()).digest('hex');
        assert.equal(digest, compiler, 'compiler response SHA-256');
        row.compilerResponses.push(digest);
      })());
    });
    try {
      await page.goto('http://127.0.0.1:' + server.address().port + '/run/', { waitUntil: 'domcontentloaded' });
      await page.fill('#name', imageRef);
      await page.locator('details').first().evaluate((element) => { element.open = true; });
      await page.fill('#args', '["/bin/sh","-l"]');
      await page.click('#run');
      await page.waitForFunction(
        () => /# /.test(window.serial) || document.querySelector('#stage[data-mode=error]'),
        null,
        { timeout: 180000, polling: 50 },
      );
      assert.ok(await page.evaluate(() => /# /.test(window.serial)), 'Alpine shell prompt');
      row.resolvedImageDigest = await page.locator('#digest').getAttribute('title');
      assert.match(row.resolvedImageDigest ?? '', /^sha256:[a-f0-9]{64}$/, 'resolved Alpine image digest');
      assert.equal(row.resolvedImageDigest, expectedImageDigest, 'ephemeral image manifest digest');
      const program = 'set -eu\ntest "$(uname -m)" = x86_64\necho "C3_ARCH=$(uname -m)"\n' + scripts[app];
      const encoded = Buffer.from(program, 'utf8').toString('base64');
      const base64Path = `/tmp/c3-${app}.b64`;
      let stageSequence = 0;
      async function sendLine(command) {
        const marker = `C3_STAGE_OK_${app}_${stageSequence++}`;
        const lineOffset = await page.evaluate(() => window.serial.length);
        await page.locator('.xterm-helper-textarea').focus();
        await page.keyboard.insertText(`${command} && printf '\\n${marker}\\n'`);
        await page.keyboard.press('Enter');
        await page.waitForFunction(
          ({ offset, marker }) => window.serial.slice(offset).split('\n').some((line) => line.replaceAll('\r', '') === marker) ||
            document.querySelector('#stage[data-mode=error]'),
          { offset: lineOffset, marker },
          { timeout: 90000, polling: 50 },
        );
      }
      await sendLine(`: > '${base64Path}'`);
      const chunks = encoded.match(/.{1,600}/g) ?? [];
      for (const chunk of chunks) await sendLine(`printf '%s' '${chunk}' >> '${base64Path}'`);
      const offset = await page.evaluate(() => window.serial.length);
      const command = `base64 -d '${base64Path}' >/tmp/c3-${app}.sh && /bin/sh /tmp/c3-${app}.sh; rc=$?; printf '\\nC3_APP_DONE:${app}:%s\\n' "$rc"`;
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.insertText(command);
      await page.keyboard.press('Enter');
      await page.waitForFunction(
        ({ app, offset }) => new RegExp('C3_APP_DONE:' + app + ':[0-9]+\\n').test(window.serial.slice(offset)) &&
          /(?:^|\n)[^\n]*[#$] /.test(window.serial.slice(offset)) ||
          document.querySelector('#stage[data-mode=error]'),
        { app, offset },
        { timeout: 720000, polling: 100 },
      );
      serial = await page.evaluate(() => window.serial);
      const normalizedSerial = serial.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replaceAll('\r', '');
      const resultLine = normalizedSerial.match(new RegExp('C3_APP_DONE:' + app + ':(\\d+)'));
      row.rc = resultLine ? Number(resultLine[1]) : null;
      row.arch = normalizedSerial.match(/^C3_ARCH=(\S+)$/m)?.[1] ?? null;
      const marker = normalizedSerial.match(expectedMarkers[app]);
      row.outputMarker = marker?.[0] ?? null;
      row.pass = row.rc === 0 && row.outputMarker !== null;
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.insertText('exit');
      await page.keyboard.press('Enter');
      await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 90000 });
      row.guestStage = await page.locator('#stage').innerText();
      row.guestCleanExit = row.guestStage === 'Exited 0';
      assert.equal(row.guestCleanExit, true, 'guest clean exit');
      await shutdownEvent;
      await Promise.all(responseChecks);
      row.shutdown = shutdowns.at(-1) ?? null;
      row.wallMs = Math.round(performance.now() - startedAt);
      row.retired = row.shutdown?.reuse?.evicted ?? null;
      row.compiled = row.shutdown?.reuse?.emitted ?? null;
      row.installed = row.shutdown?.installed ?? null;
      row.released = row.shutdown?.released ?? null;
      assert.equal(row.compilerResponses.length > 0, true, 'pinned preview compiler was fetched');
      assert.equal(row.shutdown?.compilerClosed, true, 'compiler closed');
      assert.equal(row.shutdown?.active, 0, 'zero active slots');
      assert.ok(row.shutdown?.installed > 0, 'slot installs observed');
      assert.equal(row.shutdown?.installed, row.shutdown?.released, 'balanced slot releases');
      assert.ok(row.wallMs > 0, 'same-run workload wall time');
      assert.ok(row.retired >= 0 && row.compiled > 0, 'memo retirement and compiled output counters');
      assert.equal(row.shutdown?.id, row.resolvedImageDigest, 'resolved image digest in shutdown report');
      assert.equal(row.arch, 'x86_64', 'x86-64 Alpine guest');
      assert.equal(row.pass, true, `${app} workload output and exit`);
      console.log('REAL_APP_RESULT', JSON.stringify(row));
    } catch (error) {
      row.error = String(error?.message ?? error).slice(0, 600);
      row.stage = await page.locator('#stage').innerText().catch(() => null);
      row.bootLog = await page.locator('#boot-log').innerText().catch(() => '');
      row.digestTitle = await page.locator('#digest').getAttribute('title').catch(() => null);
      row.serialTail = (await page.evaluate(() => window.serial).catch(() => serial)).slice(-12000);
      await Promise.allSettled(responseChecks);
      try {
        if (await page.locator('#stage[data-mode=on]').count()) {
          await page.locator('.xterm-helper-textarea').focus();
          await page.keyboard.insertText('exit');
          await page.keyboard.press('Enter');
          await page.waitForSelector('#stage[data-mode=off],#stage[data-mode=error]', { timeout: 90000 });
          if (await page.locator('#stage').innerText() === 'Exited 0') {
            await shutdownEvent;
            row.shutdown = shutdowns.at(-1) ?? null;
          }
        }
      } catch (cleanupError) {
        row.cleanupError = String(cleanupError?.message ?? cleanupError).slice(0, 400);
      }
      console.error('REAL_APP_FAILED', app, row.error, JSON.stringify(row.shutdown));
    } finally {
      row.logFile = `${app}.log`;
      row.wallMs ??= Math.round(performance.now() - startedAt);
      await writeFile(`${outputDir}/${app}.log`, await page.evaluate(() => window.serial).catch(() => serial));
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}

await writeFile(`${outputDir}/results.json`, JSON.stringify(report, null, 2) + '\n');
if (report.apps.length !== 3 || report.apps.some((row) => !row.pass)) process.exitCode = 1;
