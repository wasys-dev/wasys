# SPDX-License-Identifier: MIT
"""Localize a startup regression. Not an acceptance or timing test."""
import json
import os
import subprocess
from pathlib import Path

from codegen import SDK

assert Path('packed/probe/unkernel.sha').read_text().strip() == SDK['probe']


def run(limit):
    subprocess.run(['cp', '--reflink=auto', 'clean.ext4', 'fixed/test.ext4'], check=True)
    raw = subprocess.check_output(['timeout','24','node','consumer/probe/run.mjs',
                                   'runtime','fixed','candidate'],
        env=dict(os.environ, PAIR_MODE='hybrid',PAIR_COMPILER='prera',WAFEX_PRERA_CUTOFF=str(limit)))
    row = json.loads(raw)
    stats = row['stats']
    assert stats['cutoff'] == limit and stats['seen'] <= limit
    print('prefix',limit,'prompt',row['prompt'],'seen',stats['seen'],'terminal',row.get('terminal'),
          'last', stats['recent'][-1:] if not row['prompt'] else '',flush=True)
    with open('bisect.jsonl','a') as f:
        print(json.dumps(row),file=f)
    return row


before = run(0)
assert before['prompt'] and before.get('shutdown',{}).get('exit') == 0
full = run(100000)
if not full['prompt']:
    lo,hi = 0,full['stats']['seen']
    assert hi > 0
    while hi-lo > 1:
        mid = (lo+hi)//2
        if run(mid)['prompt']:
            lo = mid
        else:
            hi = mid
    print('rechecking observed transition',lo,hi,flush=True)
    before,after = run(lo),run(hi)
    assert before['prompt'] and not after['prompt'], 'unstable cutoff'
    raise SystemExit('Reproduced a broken boot. See bisect.jsonl for candidates.')
