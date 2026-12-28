# SPDX-License-Identifier: MIT
"""Compare cache retention policies against one pinned Linux runtime."""
import json
import os
from pathlib import Path
import subprocess
import sys

from paired import ORDERS, check

ROOT = Path('development')
SDK = dict(line.split() for line in Path(__file__).with_name('codegen-sdk.txt').read_text().splitlines())


def run(group):
    build = json.loads((ROOT / 'build.json').read_text())
    arms = ['current','cold','cold','current'] if int(group[-1]) % 2 == 0 else ['cold','current','current','cold']
    modes = ['hybrid'] * len(arms)
    rows = []
    with open('results.jsonl','x') as out:
        for arm, mode in zip(arms, modes, strict=True):
            source = arm
            rev = Path('packed',source,'unkernel.sha').read_text().strip()
            assert rev == SDK[source]
            codegen = 'compiler'
            subprocess.run(['cp','--reflink=auto','clean.ext4','fixed/test.ext4'],check=True)
            print('Booting',arm,mode,rev,flush=True)
            raw = subprocess.check_output(['timeout','160','node',f'consumer/{source}/run.mjs',
                                           'runtime','fixed','candidate'],
                                          env=dict(os.environ,PAIR_MODE=mode,PAIR_COMPILER=codegen),text=True)
            row = json.loads(raw)
            assert row['mode'] == mode
            assert row['kernel'] == build['hashes']['kernel32.wasm']
            assert row['compiler'] == build['hashes']['compiler.wasm']
            ex = row['execution']
            assert ex['cold']['compileThrows'] == 0 and ex['stats']['promotedEntries'] > 0
            assert ex['linked'].get('segmentedEnabled', False) == (False)
            assert ex['coldMemo'].get('segmented', False) == (source == 'cold')
            assert ex['linked']['branchHintsEnabled'] and ex['linked']['expandedEnabled']
            assert ex['coldMemo']['storageBytes'] <= 16 * 1024 * 1024
            assert not ex.get('modules') and not ex.get('declines')
            row.update(arm=arm,sdk=rev)
            print(json.dumps(row,separators=(',',':')),file=out,flush=True)
            rows.append(row)
    ORDERS[group] = ' '.join(modes)
    check(rows,group)


if __name__ == '__main__':
    run(sys.argv[1])
