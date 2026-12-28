# SPDX-License-Identifier: MIT
"""Same-boot Module construction and instantiation, fixed 32 MiB linked memo."""
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys

SDK = '7a077cc93b9652f44b46642ab2d14a5d950d2745'
ARMS = ('measure', 'ghost')


def check(row, arm, build):
    assert row['mode'] == 'memo' and row['node'] == 'v25.9.0'
    assert row['closed'] and row['exit'] == 0 and row['active'] == 0
    assert row['installed'] == row['released'] > 0
    assert row['kernel'] == build['hashes']['kernel32.wasm']
    assert row['compiler'] == build['codegen']['trialPC']['sha']
    linked = row['execution']['linked']
    assert linked['shortBlocks'] and linked['expandedEnabled'] and linked['branchHintsEnabled']
    assert linked['maxPayloadBytes'] == 32 * 1024 * 1024
    host = row['execution']['moduleReuse']
    assert host['mode'] == arm
    assert host['lookupFailures'] == host['constructFailures'] == host['instantiateFailures'] == 0
    assert host['lookups'] == host['hits'] + host['misses']
    assert host['constructs'] + host['hits'] == host['instantiations']
    assert host['bytes'] <= host['maxBytes'] == 8 * 1024 * 1024
    assert host['entries'] <= host['maxEntries'] == 2048
    if arm == 'measure':
        assert host['hits'] == host['ghostBytes'] == 0
    else:
        assert host['ghostBytes'] == 1024 * 1024
    assert [(r['workload'],r['round']) for r in row['shortExec']] == [
        ('true','A'),('python','A'),('true','B'),('python','B')]
    for r in row['shortExec']:
        assert r['count'] == 12 and r['correct'] and r['exitStatus'] == 0
        assert r['elapsedMs'] > 0


def run(group):
    build = json.loads(Path('development/build.json').read_text())
    assert int(group) in range(4)
    assert Path('packed/sdk/unkernel.sha').read_text().strip() == SDK
    with open('results.jsonl', 'x') as out:
        for arm in (ARMS if int(group) % 2 == 0 else ARMS[::-1]):
            subprocess.run(['cp','--reflink=auto','clean.ext4','fixed/test.ext4'], check=True)
            print('Booting module retention', group, arm, flush=True)
            raw = subprocess.check_output(
                ['timeout','220','node','consumer/run.mjs','runtime','fixed','candidate'],
                env=dict(os.environ, PAIR_MODE='memo', PAIR_COMPILER='trialPC',
                         WAFEX_LINKED_PC='off', WAFEX_LINKED_TIMING='0',
                         WAFEX_MEMO_POLICY='reuse', WAFEX_MODULE_MODE=arm,
                         WAFEX_SHORT_EXEC='1'), text=True)
            row = json.loads(raw)
            check(row, arm, build)
            row.update(arm=arm, sdk=SDK)
            print(json.dumps(row, separators=(',', ':')), file=out, flush=True)


def measure(row, workload):
    rounds = [r for r in row['shortExec'] if r['workload'] == workload]
    return {key:sum(r['elapsedMs'] if key == 'ms' else r['compileCalls'][key] for r in rounds)
            for key in ('ms','jit','moduleOutputs','moduleHits','hostConstructs','hostConstructMs',
                        'hostInstances','hostInstantiateMs','hostLookupMs')}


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
    print('## Module retention: fixed 32 MiB linked memo')
    print()
    print('Each row covers 24 real execs per workload per runner. Both arms time Module construction and '
          'fresh instantiation separately. The ghost arm retains at most 8 MiB of Wasm bytes and 2048 Modules '
          'plus a 1 MiB fingerprint table. RSS also includes engine-owned memory.')
    print()
    print('| Workload | Arm | Total ms | Wasm outputs | Module builds | Module build ms | '
          'Instance ms | Lookup ms | Module hits | Peak KiB |')
    print('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|')
    for workload in ('true','python'):
        for arm in ARMS:
            values = [measure(g[arm], workload) for g in groups]
            med = lambda k: statistics.median(v[k] for v in values)
            rss = statistics.median(g[arm]['resources']['peakKiB'] for g in groups)
            print(f"| {workload} | {arm} | {med('ms'):.1f} | {med('moduleOutputs'):.1f} | "
                  f"{med('hostConstructs'):.1f} | {med('hostConstructMs'):.1f} | "
                  f"{med('hostInstantiateMs'):.1f} | {med('hostLookupMs'):.1f} | {med('moduleHits'):.1f} | {rss:.0f} |")
        ratios = [measure(g['ghost'],workload)['ms'] / measure(g['measure'],workload)['ms'] for g in groups]
        print()
        print(f'{workload}: median paired ghost/measure time **{statistics.median(ratios):.3f}×**.')
        print()


if __name__ == '__main__':
    if sys.argv[1] == 'run':
        run(sys.argv[2])
    else:
        report(Path(sys.argv[2]))
