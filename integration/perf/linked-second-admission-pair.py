# SPDX-License-Identifier: MIT
"""Fixed 32 MiB linked-memo admission on real Linux exec workloads."""
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys

SDK = 'e4791670eab2cf9bc4629fff4262fdefaa09865d'
ARMS = ('reuse', 'reuse-second')


def check(row, arm, build):
    assert row['mode'] == 'memo' and row['node'] == 'v25.9.0'
    assert row['closed'] and row['exit'] == 0 and row['active'] == 0
    assert row['installed'] == row['released'] > 0
    assert row['kernel'] == build['hashes']['kernel32.wasm']
    assert row['compiler'] == build['codegen']['trialPC']['sha']
    linked = row['execution']['linked']
    assert linked['shortBlocks'] and linked['expandedEnabled'] and linked['branchHintsEnabled']
    assert linked['admission'] == ('all' if arm == 'reuse' else 'second')
    assert linked['maxPayloadBytes'] == 32 * 1024 * 1024
    assert linked['bytes'] <= linked['maxPayloadBytes']
    assert linked['admissionMetadataBytes'] == (0 if arm == 'reuse' else 32768 * 28)
    assert (linked['admissionRejects'] == 0) == (arm == 'reuse')
    assert [(r['workload'], r['round']) for r in row['shortExec']] == [
        ('true','A'), ('python','A'), ('true','B'), ('python','B')]
    for r in row['shortExec']:
        assert r['count'] == 12 and r['correct'] and r['exitStatus'] == 0
        assert r['elapsedMs'] > 0 and r['compileCalls']['jit'] >= r['compileCalls']['moduleOutputs'] >= 0


def run(group):
    build = json.loads(Path('development/build.json').read_text())
    assert int(group) in range(4)
    assert Path('packed/sdk/unkernel.sha').read_text().strip() == SDK
    with open('results.jsonl', 'x') as out:
        for arm in (ARMS if int(group) % 2 == 0 else ARMS[::-1]):
            subprocess.run(['cp','--reflink=auto','clean.ext4','fixed/test.ext4'], check=True)
            print('Booting linked second admission', group, arm, flush=True)
            raw = subprocess.check_output(
                ['timeout','220','node','consumer/run.mjs','runtime','fixed','candidate'],
                env=dict(os.environ, PAIR_MODE='memo', PAIR_COMPILER='trialPC',
                         WAFEX_LINKED_PC='off', WAFEX_LINKED_TIMING='0',
                         WAFEX_MEMO_POLICY=arm, WAFEX_SHORT_EXEC='1'), text=True)
            row = json.loads(raw)
            check(row, arm, build)
            row.update(arm=arm, sdk=SDK)
            print(json.dumps(row, separators=(',', ':')), file=out, flush=True)


def measure(row, workload):
    rounds = [r for r in row['shortExec'] if r['workload'] == workload]
    return {key:sum(r['elapsedMs'] if key == 'ms' else r['compileCalls'][key] for r in rounds)
            for key in ('ms','jit','moduleOutputs','evictions','admissionRejects','admissionRepeats')}


def report(root):
    groups = []
    for i in range(4):
        folder, = root.glob(f'*-{i}')
        rows = [json.loads(line) for line in (folder / 'results.jsonl').read_text().splitlines()]
        assert [r['arm'] for r in rows] == list(ARMS if i % 2 == 0 else ARMS[::-1])
        build = json.loads((folder / 'development/build.json').read_text())
        for row in rows:
            assert row['sdk'] == SDK
            check(row, row['arm'], build)
        groups.append({r['arm']:r for r in rows})
    all_rows = [r for group in groups for r in group.values()]
    for key in ('kernel','compiler','executables','linkedHash','node','pythonFixture','pythonImage'):
        assert len({json.dumps(r[key], sort_keys=True) for r in all_rows}) == 1, key
    print('## Linked memo: fixed 32 MiB second observation')
    print()
    print('Both arms use exact byte checks, expanded short blocks and branch hints. '
          'Second admission uses a bounded 896 KiB key hint table; it stores no compiled data. '
          'Each workload covers 24 real execs per arm per runner.')
    print()
    print('| Workload | Arm | Median ms | JIT calls | Emitted modules | Evictions | First observations | Repeat admissions |')
    print('|---|---|---:|---:|---:|---:|---:|---:|')
    for workload in ('true','python'):
        for arm in ARMS:
            values = [measure(g[arm], workload) for g in groups]
            med = lambda k: statistics.median(v[k] for v in values)
            print(f"| {workload} | {arm} | {med('ms'):.1f} | {med('jit'):.1f} | "
                  f"{med('moduleOutputs'):.1f} | {med('evictions'):.1f} | "
                  f"{med('admissionRejects'):.1f} | {med('admissionRepeats'):.1f} |")
        ratios = [measure(g['reuse-second'],workload)['ms'] / measure(g['reuse'],workload)['ms'] for g in groups]
        print()
        print(f'{workload}: median paired second/all time **{statistics.median(ratios):.3f}×**.')
        print()


if __name__ == '__main__':
    if sys.argv[1] == 'run':
        run(sys.argv[2])
    else:
        report(Path(sys.argv[2]))
