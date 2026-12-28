# SPDX-License-Identifier: MIT
"""Fixed 32 MiB linked-memo admission on real Linux exec workloads."""
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys

SDK = 'dbb56a84640e1361b88e093c9f31b3a7087ea09a'
ARMS = ('reuse', 'reuse-pc75', 'reuse-pc50')
ORDERS = (ARMS, (ARMS[1], ARMS[2], ARMS[0]), (ARMS[2], ARMS[0], ARMS[1]),
          (ARMS[0], ARMS[2], ARMS[1]))


def check(row, arm, build):
    assert row['mode'] == 'memo' and row['node'] == 'v25.9.0'
    assert row['closed'] and row['exit'] == 0 and row['active'] == 0
    assert row['installed'] == row['released'] > 0
    assert row['kernel'] == build['hashes']['kernel32.wasm']
    assert row['compiler'] == build['codegen']['trialPC']['sha']
    linked = row['execution']['linked']
    assert linked['shortBlocks'] and linked['expandedEnabled'] and linked['branchHintsEnabled']
    assert linked['admission'] == {'reuse':'all','reuse-pc75':'pc75','reuse-pc50':'pc50'}[arm]
    assert linked['maxPayloadBytes'] == 32 * 1024 * 1024
    assert linked['bytes'] <= linked['maxPayloadBytes']
    assert (linked['admissionRejects'] == 0) == (arm == 'reuse')
    assert [(r['workload'], r['round']) for r in row['shortExec']] == [
        ('true','A'), ('python','A'), ('true','B'), ('python','B')]
    for r in row['shortExec']:
        assert r['count'] == 12 and r['correct'] and r['exitStatus'] == 0
        assert r['elapsedMs'] > 0 and r['compileCalls']['jit'] >= r['compileCalls']['moduleOutputs'] >= 0


def run(group):
    build = json.loads(Path('development/build.json').read_text())
    assert Path('packed/sdk/unkernel.sha').read_text().strip() == SDK
    with open('results.jsonl', 'x') as out:
        for arm in ORDERS[int(group)]:
            subprocess.run(['cp','--reflink=auto','clean.ext4','fixed/test.ext4'], check=True)
            print('Booting linked PC admission', group, arm, flush=True)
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
            for key in ('ms','jit','moduleOutputs','hints','evictions','admissionRejects')}


def report(root):
    groups = []
    for i in range(4):
        folder, = root.glob(f'*-{i}')
        rows = [json.loads(line) for line in (folder / 'results.jsonl').read_text().splitlines()]
        assert [r['arm'] for r in rows] == list(ORDERS[i])
        build = json.loads((folder / 'development/build.json').read_text())
        for row in rows:
            assert row['sdk'] == SDK
            check(row, row['arm'], build)
        groups.append({r['arm']:r for r in rows})
    all_rows = [r for group in groups for r in group.values()]
    for key in ('kernel','compiler','executables','linkedHash','node','pythonFixture','pythonImage'):
        assert len({json.dumps(r[key], sort_keys=True) for r in all_rows}) == 1, key
    print('## Linked memo: fixed 32 MiB PC admission')
    print()
    print('All arms use exact input and context checks, expanded short blocks and branch hints. '
          'Each workload covers 24 real execs per arm per runner. Timings include guest shell and serial acknowledgement.')
    print()
    print('| Workload | Arm | Median ms | JIT calls | Emitted modules | Evictions | Admission rejects |')
    print('|---|---|---:|---:|---:|---:|---:|')
    ratios = []
    for workload in ('true','python'):
        for arm in ARMS:
            values = [measure(g[arm], workload) for g in groups]
            med = lambda k: statistics.median(v[k] for v in values)
            print(f"| {workload} | {arm} | {med('ms'):.1f} | {med('jit'):.1f} | "
                  f"{med('moduleOutputs'):.1f} | {med('evictions'):.1f} | {med('admissionRejects'):.1f} |")
        for arm in ARMS[1:]:
            values = [measure(g[arm],workload)['ms'] / measure(g['reuse'],workload)['ms'] for g in groups]
            ratios.append(f'{workload} {arm}: {statistics.median(values):.3f}×')
    print()
    print('Median paired time relative to reuse: ' + '; '.join(ratios) + '.')


if __name__ == '__main__':
    if sys.argv[1] == 'run':
        run(sys.argv[2])
    else:
        report(Path(sys.argv[2]))
