# SPDX-License-Identifier: MIT
"""Compare fixed-size translation pools on identical Linux binaries."""
import hashlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys

BUDGETS = {'base8': 8, 'share8': 8, 'base32': 32, 'share32': 32}
ORDERS = {'first': ('base8', 'share8', 'base32', 'share32'),
          'second': ('share32', 'base32', 'share8', 'base8'),
          'third': ('base32', 'share32', 'base8', 'share8'),
          'fourth': ('share8', 'base8', 'share32', 'base32')}
SDK = 'b00b1b8184a97bee43904a26aea5fd19418bbcf1'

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
    assert link['maxPayloadBytes'] == BUDGETS[arm] * 1024**2
    assert 0 < link['bytes'] <= link['maxPayloadBytes']
    assert (link['sharedViews'] > 0) == arm.startswith('share')
    assert (link['savedCopyBytes'] > 0) == arm.startswith('share')
    assert 0 <= link['backingBytes'] <= link['bytes']
    assert ex['pcShadow'] is None and ex['pcTiming'] is None
    assert ex['pcReplay']['hits'] == link['replayedOutputs'] > 0
    assert row['linkedPair'][1]['compileCalls']['pcReplay_hits'] > 0
    assert link['branchHintsEnabled'] and link['branchHintHits'] > 0
    assert all(x['compileCalls']['moduleOutputs'] >= 0 for x in row['launch'])
    assert row['batch']['compileCalls']['jit'] >= row['batch']['compileCalls']['moduleOutputs']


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
                env=dict(os.environ, PAIR_MODE='memo', PAIR_COMPILER='trialPC',
                         WAFEX_LINKED_PC='replay-fast-hints', RESIDENT_MIB=str(BUDGETS[arm]),
                         SHARE_BACKING='1' if arm.startswith('share') else '0'),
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
    print('## Translation payload budgets on Alpine x86-64')
    print('Fresh Node process per boot. Same compiler, kernel, disk and x86 programs per pair.')
    print('| Order | Policy | Shell ms | First ms | B-D ms | Batch ms | Batch JIT calls | Batch modules | Branch requests | Evictions | VM modules | Peak RSS MiB |')
    print('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
    for order, group in zip(ORDERS, groups, strict=True):
        for arm, r in group.items():
            b = r['batch']
            c = b['compileCalls']
            print(f"| {order} | {arm} | {r['promptMs']:.1f} | {r['launch'][0]['elapsedMs']:.1f} | "
                  f"{sum(x['elapsedMs'] for x in r['launch'][1:]):.1f} | {b['elapsedMs']:.1f} | "
                  f"{c['jit']} | {c['moduleOutputs']} | {c['branchRequests']} | {c['evictions']} | "
                  f"{r['execution']['linked']['moduleOutputs']} | {r['resources']['peakKiB']/1024:.1f} |")


if __name__ == '__main__':
    if sys.argv[1] == 'report':
        report(Path(sys.argv[2]))
    else:
        run(sys.argv[1])
