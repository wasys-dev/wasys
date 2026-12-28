# SPDX-License-Identifier: MIT
"""Matched real Linux boots for off, shadow and opt-in linked-PC replay."""
import hashlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys

ORDERS = {
    'forward': ('off', 'shadow', 'replay'),
    'reverse': ('replay', 'shadow', 'off'),
}
SDK = 'f1410d44e8f1e6e2a4895a321850baaa71ac7464'


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def check(row, arm, build):
    assert row['mode'] == 'memo' and row['node'] == 'v25.9.0'
    assert row['closed'] and row['exit'] == 0 and row['active'] == 0
    assert row['installed'] == row['released'] > 0
    assert row['kernel'] == build['hashes']['kernel32.wasm']
    assert row['compiler'] == build['codegen']['trialPC']['sha']
    assert row['batch']['count'] == 12 and row['batch']['elapsedMs'] > 0
    for name in ('userland', 'userlandPipeline'):
        assert len(row[name]) == 2
        assert all(v['correct'] and v['exitStatus'] == 0 for v in row[name])
    assert [v['round'] for v in row['launch']] == list('ABCD')
    assert all(v['correct'] and v['exitStatus'] == 0 for v in row['launch'])
    assert [v['variant'] for v in row['linkedPair']] == ['A', 'B']
    assert all(v['correct'] and v['exitStatus'] == 0 for v in row['linkedPair'])
    ex = row['execution']
    link = ex['linked']
    assert ex['calls'] > 0 and link['moduleOutputs'] > 0
    assert link['moduleOutputs'] + link['branchRequests'] <= ex['calls']
    assert link['bytes'] <= 8 * 1024 * 1024
    assert (ex['pcShadow'] is not None) == (arm == 'shadow')
    assert (ex['pcReplay'] is not None) == (arm == 'replay')
    if arm == 'shadow':
        shadow = ex['pcShadow']
        assert shadow['matches'] > 0 and shadow['mismatches'] == shadow['invalid'] == 0
        assert shadow['matches'] == shadow['hits']
    if arm == 'replay':
        replay = ex['pcReplay']
        assert replay['hits'] > 0 and replay['hits'] == link['replayedOutputs']
        assert replay['bytes'] <= 4 * 1024 * 1024 and replay['entries'] <= 2048
        assert row['linkedPair'][1]['compileCalls']['pcReplay_hits'] > 0
    else:
        assert link['replayedOutputs'] == 0


def run(group):
    build = json.loads(Path('development/build.json').read_text())
    assert Path('packed/sdk/unkernel.sha').read_text().strip() == SDK
    assert digest('development/trialPC.wasm') == build['codegen']['trialPC']['sha']
    with open('results.jsonl', 'x') as out:
        for arm in ORDERS[group]:
            subprocess.run(['cp', '--reflink=auto', 'clean.ext4', 'fixed/test.ext4'], check=True)
            print('Booting linked PC', group, arm, flush=True)
            raw = subprocess.check_output(
                ['timeout', '160', 'node', 'consumer/run.mjs', 'runtime', 'fixed', 'candidate'],
                env=dict(os.environ, PAIR_MODE='memo', PAIR_COMPILER='trialPC', WAFEX_LINKED_PC=arm),
                text=True)
            row = json.loads(raw)
            check(row, arm, build)
            row.update(arm=arm, sdk=SDK)
            print(json.dumps(row, separators=(',', ':')), file=out, flush=True)
            print('Completed', arm, 'actual JIT calls', row['execution']['calls'],
                  'replayed', row['execution']['linked']['replayedOutputs'], flush=True)


def report(root):
    groups = []
    for group in ORDERS:
        paths = list(root.glob(f'*-{group}/results.jsonl'))
        if not paths:
            raise ValueError('missing Linux round: ' + group)
        # Retry artifacts have distinct names. Select the latest attempt for
        # this group, including groups that succeeded on the first attempt.
        def attempt(path):
            parts = path.parent.name.split('-')
            return int(parts[-2]) if len(parts) == 5 and parts[-2].isdigit() else 0
        path = max(paths, key=attempt)
        rows = [json.loads(line) for line in path.read_text().splitlines()]
        assert [r['arm'] for r in rows] == list(ORDERS[group])
        build = json.loads((path.parent / 'development/build.json').read_text())
        for row in rows:
            check(row, row['arm'], build)
            assert row['sdk'] == SDK
        groups.append({r['arm']:r for r in rows})
    rows = [r for g in groups for r in g.values()]
    for key in ('kernel', 'compiler', 'executables', 'linkedHash', 'node'):
        assert len({json.dumps(r[key], sort_keys=True) for r in rows}) == 1, key
    print('## Linked PC replay: matched Linux boots')
    print()
    print('Each round uses a fresh Node process and clean disk. Times cover the two userland '
          'and two pipeline rounds; counters and peak cover the whole VM.')
    print()
    print('| Round | Arm | Userland ms | Pipeline ms | Batch ms | Shell ms | Peak MiB | Actual JIT calls | Replayed | Shadow matches |')
    print('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|')
    for group, values in zip(ORDERS, groups, strict=True):
        for arm in ORDERS[group]:
            r = values[arm]; ex = r['execution']
            u = sum(x['elapsedMs'] for x in r['userland'])
            p = sum(x['elapsedMs'] for x in r['userlandPipeline'])
            print(f"| {group} | {arm} | {u:.1f} | {p:.1f} | {r['batch']['elapsedMs']:.1f} | "
                  f"{r['promptMs']:.1f} | {r['resources']['peakKiB']/1024:.1f} | {ex['calls']} | "
                  f"{ex['linked']['replayedOutputs']} | {(ex['pcShadow'] or {}).get('matches', 0)} |")
    ratios = []
    for g in groups:
        def total(r):
            return sum(v['elapsedMs'] for k in ('userland', 'userlandPipeline') for v in r[k])
        ratios.append(total(g['replay']) / total(g['off']))
    print()
    print(f"Median paired replay/off userland + pipeline ratio: **{statistics.median(ratios):.3f}×**. "
          'Lower is better; two rounds are exploratory.')


if __name__ == '__main__':
    if sys.argv[1] == 'report':
        report(Path(sys.argv[2]))
    else:
        run(sys.argv[1])
