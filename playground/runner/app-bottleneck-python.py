# SPDX-License-Identifier: MIT
import json
import os
import re
import sys

raw_maps = open('/proc/self/maps', 'r', encoding='ascii').read().splitlines()
print('C3_MAP|' + json.dumps({'process': 'python312', 'pid': os.getpid(), 'raw': raw_maps}, separators=(',', ':')))
print('C3_PHASE|python312|startup_complete')
print('C3_PHASE|python312|loop_begin')
n = 50_000
total = 0
buckets = {}
for i in range(n):
    total += 3 * i if i % 2 == 0 else 5 * i
    key = 'k' + str(i % 257)
    buckets[key] = buckets.get(key, 0) + i % 19
bucket_total = sum(buckets.values())
if total != 4_999_925_000 or bucket_total != 449_956:
    raise SystemExit('PYTHON_LOOP_FAIL')
print('C3_PHASE|python312|loop_complete')
print('C3_PHASE|python312|json_regex_begin')
payload = {'sum': total, 'buckets': buckets}
encoded = json.dumps(payload, sort_keys=True)
decoded = json.loads(encoded)
matches = len(re.findall(r'(region|probe)', 'wasys region probe ' * 256))
if decoded != payload or matches != 512:
    raise SystemExit('PYTHON_JSON_REGEX_FAIL')
print('C3_PHASE|python312|json_regex_complete')
print('PYTHON_OK version=%d.%d loops=%d sum=%d buckets=%d matches=%d json=roundtrip' % (
    sys.version_info.major, sys.version_info.minor, n, total, bucket_total, matches))
