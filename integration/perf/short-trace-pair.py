# SPDX-License-Identifier: MIT
"""Matched Linux boots for exact short traces on real repeated execs."""
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys

PINS = {'off':'abc8c6c648451aa0b6ce5af1b66265f624291a8b',
        'on':'6498ff3084a8b6d904704e96082aad53d0b95bd3'}


def check(row, arm, build):
    assert row['mode'] == 'memo' and row['node'] == 'v25.9.0'
    assert row['closed'] and row['exit'] == 0 and row['active'] == 0
    assert row['installed'] == row['released'] > 0
    assert row['kernel'] == build['hashes']['kernel32.wasm']
    assert row['compiler'] == build['codegen']['trialPC']['sha']
    assert bool(row['execution']['linked'].get('shortBlocks', False)) == (arm == 'on')
    assert row['execution']['linked']['bytes'] <= 8 * 1024 * 1024
    assert [(r['workload'], r['round']) for r in row['shortExec']] == [
        ('true','A'), ('python','A'), ('true','B'), ('python','B')]
    for r in row['shortExec']:
        assert r['count'] == 12 and r['correct'] and r['exitStatus'] == 0
        assert r['elapsedMs'] > 0 and r['compileCalls']['jit'] >= r['compileCalls']['moduleOutputs'] >= 0
        if arm == 'off':
            assert r['compileCalls']['shortHits'] == 0


def run(group):
    build = json.loads(Path('development/build.json').read_text())
    assert int(group) in range(4)
    order = ('off','on') if int(group) % 2 == 0 else ('on','off')
    with open('results.jsonl', 'x') as out:
        for arm in order:
            assert Path('packed', arm, 'unkernel.sha').read_text().strip() == PINS[arm]
            subprocess.run(['cp','--reflink=auto','clean.ext4','fixed/test.ext4'], check=True)
            print('Booting short trace', group, arm, flush=True)
            raw = subprocess.check_output(
                ['timeout','220','node',f'consumer/{arm}/run.mjs','runtime','fixed','candidate'],
                env=dict(os.environ, PAIR_MODE='memo', PAIR_COMPILER='trialPC',
                         WAFEX_LINKED_PC='off', WAFEX_LINKED_TIMING='0',
                         WAFEX_SHORT_EXEC='1'), text=True)
            row = json.loads(raw)
            check(row, arm, build)
            row.update(arm=arm, sdk=PINS[arm])
            print(json.dumps(row, separators=(',', ':')), file=out, flush=True)


def measure(row, workload, phase=None):
    rows = [r for r in row['shortExec'] if r['workload'] == workload
            and (phase is None or r['round'] == phase)]
    return {key:sum(r['elapsedMs'] if key == 'ms' else r['compileCalls'][key] for r in rows)
            for key in ('ms','jit','moduleOutputs','shortHits')}


def report(root):
    groups = []
    for i in range(4):
        folder, = root.glob(f'*-{i}')
        rows = [json.loads(line) for line in (folder / 'results.jsonl').read_text().splitlines()]
        assert [r['arm'] for r in rows] == (['off','on'] if i % 2 == 0 else ['on','off'])
        build = json.loads((folder / 'development/build.json').read_text())
        for r in rows:
            assert r['sdk'] == PINS[r['arm']]
            check(r, r['arm'], build)
        groups.append({r['arm']:r for r in rows})
    all_rows = [r for group in groups for r in group.values()]
    for key in ('kernel','compiler','executables','linkedHash','node','pythonFixture','pythonImage'):
        assert len({json.dumps(r[key], sort_keys=True) for r in all_rows}) == 1, key
    print('## Exact short traces: repeated exec')
    print()
    print('Each arm runs 12 real processes per phase, twice per workload. '
          'JIT counts are actual compiler calls, not memo hits. '
          'Elapsed times include guest shell and serial acknowledgement. '
          'The four rounds alternate arm order on each runner.')
    print()
    print('| Workload | Arm | Median ms | Median JIT calls | Median emitted modules | Median short hits |')
    print('|---|---|---:|---:|---:|---:|')
    for workload in ('true','python'):
        for arm in ('off','on'):
            vals = [measure(g[arm], workload) for g in groups]
            med = lambda k: statistics.median(v[k] for v in vals)
            print(f"| {workload} | {arm} | {med('ms'):.1f} | {med('jit'):.1f} | "
                  f"{med('moduleOutputs'):.1f} | {med('shortHits'):.1f} |")
        ratios = [measure(g['on'],workload)['ms'] / measure(g['off'],workload)['ms'] for g in groups]
        print(f'')
        print(f'{workload}: median paired on/off time **{statistics.median(ratios):.3f}×**.')
        print()
    print('Fixture: official amd64 Python 3.12 Alpine image, exact image and executable '
          'digests checked across rounds. No runtime or authorization state is shared across processes.')


if __name__ == '__main__':
    if sys.argv[1] == 'run':
        run(sys.argv[2])
    else:
        report(Path(sys.argv[2]))
