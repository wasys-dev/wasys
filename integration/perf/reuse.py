# SPDX-License-Identifier: MIT
"""Compare complete SDK builds without injecting code into installed packages."""
import json
from pathlib import Path
import hashlib
import os
import subprocess
import sys

from paired import check, ORDERS

ARMS = ['upstream', 'base', 'stream', 'hints', 'expanded', 'modules']


def order(group, arms=ARMS):
    i = int(group[-1])
    # Pair runner 0 with the reverse of its order, and rotate the other pair.
    slots = arms if i < 2 else arms[3:] + arms[:3]
    return slots[::-1] if i % 2 else slots


def run(group):
    hashes = json.loads(Path('development/build.json').read_text())['hashes']
    for name in ['upstream32.wasm', 'kernel32.wasm', 'compiler.wasm']:
        assert hashlib.sha256(Path('development', name).read_bytes()).hexdigest() == hashes[name]
    perf = group.startswith('reuse')
    arms = order(group) if perf else ['modules'] * 4
    modes = (['upstream' if a == 'upstream' else 'hybrid' for a in arms] if perf
             else ORDERS['exceptions'].split())
    rows = []
    with open('results.jsonl', 'x') as out:
        for arm, mode in zip(arms, modes, strict=True):
            source = 'base' if arm == 'upstream' else arm
            rev = Path('packed', source, 'unkernel.sha').read_text().strip()
            subprocess.run(['cp', '--reflink=auto', 'clean.ext4', 'fixed/test.ext4'], check=True)
            print('Booting', arm, mode, rev, flush=True)
            raw = subprocess.check_output(['timeout', '160', 'node', f'consumer/{source}/run.mjs',
                                           'runtime', 'fixed', 'candidate'],
                                          env=dict(os.environ, PAIR_MODE=mode), text=True)
            r = json.loads(raw)
            assert r['mode'] == mode
            assert r['kernel'] == hashes['upstream32.wasm' if mode=='upstream' else 'kernel32.wasm']
            if mode != 'upstream':
                assert r['compiler'] == hashes['compiler.wasm']
            if mode == 'hybrid':
                ex = r['execution']
                assert ex['cold']['compileThrows'] == 0 and ex['stats']['promotedEntries'] > 0
                if arm != 'base':
                    assert ex['coldMemo']['hits'] > 0
                if arm in ('hints', 'expanded', 'modules'):
                    assert ex['linked']['branchHintsEnabled']
                    assert ex['linked']['expandedEnabled'] == (arm != 'hints')
                if arm == 'modules':
                    assert ex['modules']['hits'] + ex['modules']['misses'] == r['installed']
            r.update(arm=arm, sdk=rev)
            print(json.dumps(r, separators=(',',':')), file=out, flush=True)
            print('Poweroff', arm, mode, round(r['promptMs']), r['execution'].get('calls'), flush=True)
            rows.append(r)
    if perf:
        ORDERS[group] = ' '.join(modes)
    check(rows, group)


if __name__ == '__main__':
    run(sys.argv[1])
