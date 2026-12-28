# SPDX-License-Identifier: MIT
"""Matched Linux execs: exact branch-page hints versus the same 32 MiB memo."""
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys

SDK = '18b1a90127be942f61f8a294ca351d9ac9efce9a'


def check(row, arm, build):
    assert row['mode'] == 'memo' and row['node'] == 'v25.9.0'
    assert row['closed'] and row['exit'] == 0 and row['active'] == 0
    assert row['installed'] == row['released'] > 0
    assert row['kernel'] == build['hashes']['kernel32.wasm']
    assert row['compiler'] == build['codegen']['trialPC']['sha']
    linked = row['execution']['linked']
    assert linked['shortBlocks'] and linked['expandedEnabled']
    assert linked['branchHintsEnabled'] == (arm == 'reuse')
    assert linked['maxPayloadBytes'] == 32 * 1024 * 1024
    assert linked['bytes'] <= linked['maxPayloadBytes']
    assert [(r['workload'], r['round']) for r in row['shortExec']] == [
        ('true','A'), ('python','A'), ('true','B'), ('python','B')]
    for r in row['shortExec']:
        assert r['count'] == 12 and r['correct'] and r['exitStatus'] == 0
        assert r['elapsedMs'] > 0 and r['compileCalls']['jit'] >= r['compileCalls']['moduleOutputs'] >= 0
        if arm == 'large':
            assert r['compileCalls']['hints'] == 0


def run(group):
    build = json.loads(Path('development/build.json').read_text())
    assert int(group) in range(4)
    assert Path('packed/sdk/unkernel.sha').read_text().strip() == SDK
    order = ('large','reuse') if int(group) % 2 == 0 else ('reuse','large')
    with open('results.jsonl', 'x') as out:
        for arm in order:
            subprocess.run(['cp','--reflink=auto','clean.ext4','fixed/test.ext4'], check=True)
            print('Booting exact branch hints', group, arm, flush=True)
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
            for key in ('ms','jit','moduleOutputs','hints','branchRequests')}


def report(root):
    groups = []
    for i in range(4):
        folder, = root.glob(f'*-{i}')
        rows = [json.loads(line) for line in (folder / 'results.jsonl').read_text().splitlines()]
        assert [r['arm'] for r in rows] == (['large','reuse'] if i % 2 == 0 else ['reuse','large'])
        build = json.loads((folder / 'development/build.json').read_text())
        for row in rows:
            assert row['sdk'] == SDK
            check(row, row['arm'], build)
        groups.append({r['arm']:r for r in rows})
    all_rows = [r for group in groups for r in group.values()]
    for key in ('kernel','compiler','executables','linkedHash','node','pythonFixture','pythonImage'):
        assert len({json.dumps(r[key], sort_keys=True) for r in all_rows}) == 1, key
    print('## Exact branch-page hints: repeated exec')
    print()
    print('Both arms use the same SDK and 32 MiB exact-address memo. The reuse arm also '
          'remembers a verified first-page request; the kernel must still authorize the second page. '
          'Each row covers 24 real processes. Timings include the guest shell and serial acknowledgement.')
    print()
    print('| Workload | Arm | Median ms | Median JIT calls | Median emitted modules | Median hint hits |')
    print('|---|---|---:|---:|---:|---:|')
    for workload in ('true','python'):
        for arm in ('large','reuse'):
            values = [measure(g[arm], workload) for g in groups]
            med = lambda k: statistics.median(v[k] for v in values)
            print(f"| {workload} | {arm} | {med('ms'):.1f} | {med('jit'):.1f} | "
                  f"{med('moduleOutputs'):.1f} | {med('hints'):.1f} |")
        ratios = [measure(g['reuse'],workload)['ms'] / measure(g['large'],workload)['ms'] for g in groups]
        print()
        print(f'{workload}: median paired reuse/large time **{statistics.median(ratios):.3f}×**.')
        print()


if __name__ == '__main__':
    if sys.argv[1] == 'run':
        run(sys.argv[2])
    else:
        report(Path(sys.argv[2]))
