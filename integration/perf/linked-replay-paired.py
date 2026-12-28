# SPDX-License-Identifier: MIT
"""Compare fixed-size translation pools on identical Linux binaries."""
import hashlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys

MODES = {'reference':3, 'off':0, 'early':1, 'session':3}
ORDERS = {'first': ('reference', 'off', 'early', 'session'),
          'second': ('session', 'early', 'off', 'reference'),
          'third': ('early', 'session', 'reference', 'off'),
          'fourth': ('off', 'reference', 'session', 'early')}
SDK = '82c56b09dc8bea170fe90a32195ef8a8467259cf'

def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def check(row, arm, build):
    assert row['mode'] == 'hybrid' and row['node'] == 'v25.9.0'
    assert row['closed'] and row['exit'] == 0 and row['active'] == 0
    assert row['installed'] == row['released'] > 0
    assert row['kernel'] == build['hashes']['kernel32.wasm']
    assert row['compiler'] == build['codegen']['preRA' if arm == 'reference' else 'cost']['sha']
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
    assert 0 < link['bytes'] <= link['maxPayloadBytes'] == 32*1024**2
    assert link['branchHintsEnabled'] and link['branchHintHits'] > 0
    assert ex['stats']['insnsExecuted'] > 0 and ex['cold']['compileThrows'] == 0
    if arm == 'reference':
        assert ex['preRA']['mode'] == 3
    else:
        pre = ex['preRA']
        assert pre['mode'] == MODES[arm]
        assert pre['totalFrontendDecodes'] > 0 and pre['totalRARuns'] > 0
        assert pre['wasmEmissions'] == link['moduleOutputs'] > 0
        assert row['batch']['compileCalls']['wasmEmissions'] == row['batch']['compileCalls']['moduleOutputs']
        if MODES[arm] & 1:
            assert pre['exportHits'] > 0
        if arm != 'session':
            assert pre['reuseHits'] == 0
    assert all(x['compileCalls']['moduleOutputs'] >= 0 for x in row['launch'])
    assert row['batch']['compileCalls']['jit'] >= row['batch']['compileCalls']['moduleOutputs']


def run(group):
    build = json.loads(Path('development/build.json').read_text())
    assert Path('packed/sdk/unkernel.sha').read_text().strip() == SDK
    assert digest('development/control.wasm') == build['codegen']['control']['sha']
    with open('results.jsonl', 'x') as out:
        for arm in ORDERS[group]:
            subprocess.run(['cp', '--reflink=auto', 'clean.ext4', 'fixed/test.ext4'], check=True)
            print('Booting linked PC', group, arm, flush=True)
            raw = subprocess.check_output(
                ['timeout', '160', 'node', 'consumer/run.mjs', 'runtime', 'fixed', 'candidate'],
                env=dict(os.environ, PAIR_MODE='hybrid', PAIR_COMPILER='preRA' if arm == 'reference' else 'cost',
                         PRE_RA_MODE=str(MODES[arm])),
                text=True)
            row = json.loads(raw)
            check(row, arm, build)
            row.update(arm=arm, sdk=SDK)
            print(json.dumps(row, separators=(',', ':')), file=out, flush=True)
            print('Completed', arm, 'actual JIT calls', row['execution']['calls'],
                  'hints', row['execution']['linked']['branchHintHits'], flush=True)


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
    for key in ('kernel', 'executables', 'linkedHash', 'node'):
        assert len({json.dumps(r[key], sort_keys=True) for r in rows}) == 1, key
    print('## Actual Pre-RA compiler work on Alpine x86-64')
    print('Fresh Node process per boot. W510 modes 0/1/3 and W509 mode 3. Same kernel, disk and x86 programs per pair.')
    print('| Order | Policy | Shell ms | First ms | B-D ms | Batch ms | Batch JIT calls | Batch modules | Cold calls | CIR3 hits | Pre-RA generations | Decode | RA | Restores | VM modules | Peak RSS MiB |')
    print('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
    for order, group in zip(ORDERS, groups, strict=True):
        for arm, r in group.items():
            b = r['batch']
            c = b['compileCalls']
            print(f"| {order} | {arm} | {r['promptMs']:.1f} | {r['launch'][0]['elapsedMs']:.1f} | "
                  f"{sum(x['elapsedMs'] for x in r['launch'][1:]):.1f} | {b['elapsedMs']:.1f} | "
                  f"{c['jit']} | {c['moduleOutputs']} | {c['coldCompiles']} | {c.get('cirCacheHits','-')} | {c.get('preRAGenerations','-')} | {c.get('frontendDecodes','-')} | {c.get('raRuns','-')} | {c.get('sessionReuseHits','-')} | "
                  f"{r['execution']['linked']['moduleOutputs']} | {r['resources']['peakKiB']/1024:.1f} |")


if __name__ == '__main__':
    if sys.argv[1] == 'report':
        report(Path(sys.argv[2]))
    else:
        run(sys.argv[1])
