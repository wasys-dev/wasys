# SPDX-License-Identifier: MIT
"""Matched Linux boots for ordinary and fast replay, with separate phase profiles."""
import hashlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys

ORDERS = {
    'forward': ('off', 'hints', 'indexed', 'profile-hints', 'profile-indexed'),
    'reverse': ('indexed', 'hints', 'off'),
}
SDK = '3c83c6424103cf8010cec54d1da54032ea4b4ea7'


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
    replay_arm = arm != 'off'
    profiled = arm.startswith('profile-')
    assert ex['pcShadow'] is None
    assert (ex['pcReplay'] is not None) == replay_arm
    assert (ex['pcTiming'] is not None) == profiled
    if replay_arm:
        replay = ex['pcReplay']
        assert replay['hits'] > 0 and replay['hits'] == link['replayedOutputs']
        assert replay['bytes'] <= 4 * 1024 * 1024 and replay['entries'] <= 2048
        assert row['linkedPair'][1]['compileCalls']['pcReplay_hits'] > 0
        assert replay['offsetMisses'] > 0
        indexed = arm in ('indexed', 'profile-indexed')
        assert link['branchHintsEnabled'] and link['indexedHintsEnabled'] == indexed
        assert link['branchHintHits'] > 0
        if profiled:
            t = ex['pcTiming']
            assert t['memoInputCopies'] > 0 and t['lookupCalls'] == replay['lookups']
            assert t['compileEligibleCalls'] > 0 and t['publishCalls'] > 0
            assert t['inputReuses'] > 0 and t['compileBranchCalls'] > 0
            assert t['compileBranchCalls'] == link['branchRequests']
            assert t['hintContextCalls'] > 0 and t['hintLookupCalls'] > 0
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
                env=dict(os.environ, PAIR_MODE='memo', PAIR_COMPILER='trialPC',
                         WAFEX_LINKED_PC={'off':'off','hints':'replay-fast-hints','indexed':'replay-indexed-hints',
                                          'profile-hints':'replay-fast-hints',
                                          'profile-indexed':'replay-indexed-hints'}[arm],
                         WAFEX_LINKED_TIMING='1' if arm.startswith('profile-') else '0'),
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
    print('## Linked PC indexed hints: matched Linux boots')
    print()
    print('Profile boots are excluded from paired ratios. Their clocks add overhead; '
          'phase times cover the full VM. Other rows use fresh Node processes and clean disks.')
    print()
    print('| Round | Arm | Userland ms | Pipeline ms | Batch ms | Shell ms | Peak MiB | Actual JIT calls | Replayed | Page hint hits | Offset rejects |')
    print('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
    for group, values in zip(ORDERS, groups, strict=True):
        for arm in ORDERS[group]:
            r = values[arm]; ex = r['execution']
            u = sum(x['elapsedMs'] for x in r['userland'])
            p = sum(x['elapsedMs'] for x in r['userlandPipeline'])
            print(f"| {group} | {arm} | {u:.1f} | {p:.1f} | {r['batch']['elapsedMs']:.1f} | "
                  f"{r['promptMs']:.1f} | {r['resources']['peakKiB']/1024:.1f} | {ex['calls']} | "
                  f"{ex['linked']['replayedOutputs']} | {ex['linked']['branchHintHits']} | "
                  f"{(ex['pcReplay'] or {}).get('offsetMisses', 0)} |")
    def total(r):
        return sum(v['elapsedMs'] for k in ('userland', 'userlandPipeline') for v in r[k])
    print()
    for numerator, denominator in [('indexed','hints'),('indexed','off'),('hints','off')]:
        ratios = [total(g[numerator]) / total(g[denominator]) for g in groups]
        print(f"Median paired {numerator}/{denominator} userland + pipeline: "
              f"**{statistics.median(ratios):.3f}×** (lower is better).")
    print()
    print('### Separate phase profiles')
    print()
    print('| Arm | Memo input copies | Memo copy ms | Import copies | Reused inputs | Import copy ms | Lookup ms | Eligible compile ms | Other compile ms | Page request calls | Page request ms | Hint context ms | Hint lookup ms | Remember ms | Publish ms |')
    print('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
    for arm in ('profile-hints','profile-indexed'):
        t = groups[0][arm]['execution']['pcTiming']
        print(f"| {arm} | {t['memoInputCopies']} | {t['memoInputCopyMs']:.1f} | "
              f"{t['inputCopies']} | {t['inputReuses']} | {t['inputCopyMs']:.1f} | "
              f"{t['lookupMs']:.1f} | {t['compileEligibleMs']:.1f} | {t['compileOtherMs']:.1f} | "
              f"{t['compileBranchCalls']} | {t['compileBranchMs']:.1f} | "
              f"{t['hintContextMs']:.1f} | {t['hintLookupMs']:.1f} | "
              f"{t['rememberMs']:.1f} | {t['publishMs']:.1f} |")


if __name__ == '__main__':
    if sys.argv[1] == 'report':
        report(Path(sys.argv[2]))
    else:
        run(sys.argv[1])
