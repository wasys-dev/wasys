# SPDX-License-Identifier: MIT
"""CI-only exact output diagnostics. Never authorize or replay from this data."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

SDK = 'aa3edfe166dce7c3060c65b348a84ad71a02d383'
COUNTERS = ('records', 'firstKeys', 'firstPCKeys', 'samePCNewKeys',
            'sameKeyRecompiles', 'samePCSameModule', 'crossPCSameModule',
            'newModules', 'keyOutputConflicts', 'dropped', 'evictions')


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def check(row, build):
    assert row['mode'] == 'memo' and row['node'] == 'v25.9.0'
    assert row['closed'] and row['exit'] == 0 and row['active'] == 0
    assert row['installed'] == row['released'] > 0
    assert row['kernel'] == build['hashes']['kernel32.wasm']
    assert row['compiler'] == build['codegen']['trialPC']['sha']
    assert row['batch']['count'] == 12
    assert [x['round'] for x in row['launch']] == list('ABCD')
    assert all(x['correct'] and x['exitStatus'] == 0 for x in row['launch'])
    assert [x['variant'] for x in row['linkedPair']] == ['A', 'B']
    assert all(x['correct'] and x['exitStatus'] == 0 for x in row['linkedPair'])
    ex, obs = row['execution'], row['wasmOutputStats']
    linked = ex['linked']
    assert ex['pcReplay'] is None and linked['replayedOutputs'] == 0
    assert linked['maxPayloadBytes'] == 32 * 1024 * 1024
    assert linked['bytes'] <= linked['maxPayloadBytes']
    assert ex['calls'] >= obs['records'] >= linked['moduleOutputs'] > 0
    assert obs['observerErrors'] == 0 and obs['records'] > 0
    assert obs['maxBytes'] == 32 * 1024 * 1024 and obs['bytes'] <= obs['maxBytes']
    assert obs['maxEntries'] == 16384 and obs['entries'] <= obs['maxEntries']
    assert obs['firstKeys'] + obs['sameKeyRecompiles'] + obs['dropped'] == obs['records']
    assert obs['firstPCKeys'] + obs['samePCNewKeys'] == obs['firstKeys']
    assert obs['keyOutputConflicts'] <= obs['sameKeyRecompiles']
    assert obs['crossPCSameModule'] <= obs['records'] - obs['dropped']


def run():
    build = json.loads(Path('development/build.json').read_text())
    assert Path('packed/sdk/unkernel.sha').read_text().strip() == SDK
    assert digest('development/trialPC.wasm') == build['codegen']['trialPC']['sha']
    subprocess.run(['cp', '--reflink=auto', 'clean.ext4', 'fixed/test.ext4'], check=True)
    raw = subprocess.check_output(
        ['timeout', '160', 'node', 'consumer/run.mjs', 'runtime', 'fixed', 'candidate'],
        env=dict(os.environ, PAIR_MODE='memo', PAIR_COMPILER='trialPC',
                 WAFEX_LINKED_PC='off', WAFEX_LINKED_TIMING='0',
                 WAFEX_LINKED_BUDGET='32', WAFEX_WASM_OUTPUT_OBSERVE='1'), text=True)
    row = json.loads(raw)
    check(row, build)
    row['sdk'] = SDK
    with open('results.jsonl', 'x') as out:
        print(json.dumps(row, separators=(',', ':')), file=out)


def report():
    row, = [json.loads(line) for line in Path('results.jsonl').read_text().splitlines()]
    build = json.loads(Path('development/build.json').read_text())
    assert row['sdk'] == SDK
    check(row, build)
    obs, ex = row['wasmOutputStats'], row['execution']
    print('## Exact PC: emitted Wasm duplication')
    print()
    print('Counts refer to real successful compiler outputs, not replayed blocks or engine '
          'Module instances. First and repeated mean relative to the bounded retained window. '
          'Byte equality is diagnostic only and grants no execution or reuse permission. '
          'The observer is enabled only for this run; timings are not comparable.')
    print()
    print('| Metric | Count |')
    print('|---|---:|')
    for label, key in [
        ('Real Wasm outputs observed', 'records'),
        ('First retained full keys', 'firstKeys'),
        ('First retained PC', 'firstPCKeys'),
        ('New key at a retained PC', 'samePCNewKeys'),
        ('Same full key compiled again', 'sameKeyRecompiles'),
        ('Same PC with identical emitted bytes', 'samePCSameModule'),
        ('Different PC with identical emitted bytes', 'crossPCSameModule'),
        ('Previously unseen emitted bytes', 'newModules'),
        ('Same key with different emitted bytes', 'keyOutputConflicts'),
        ('Untracked outputs', 'dropped'), ('Evicted keys', 'evictions'),
        ('Retained keys', 'entries'), ('Retained payload bytes', 'bytes'),
    ]:
        print(f'| {label} | {obs[key]} |')
    print()
    print(f"Previously retained PC recompiled: {obs['sameKeyRecompiles'] + obs['samePCNewKeys']}. "
          "Same-PC and cross-PC byte matches can overlap.")
    print()
    print(f"Compiler calls: {ex['calls']}; returned modules: {ex['linked']['moduleOutputs']}; "
          f"slot installations: {row['installed']}.")
    print()
    print('### Per launch and batch')
    print()
    print('| Phase | Outputs | Same key | Same PC new key | Other PC same bytes |')
    print('|---|---:|---:|---:|---:|')
    for phase, counters in [(f"Launch {r['round']}", r['compileCalls']) for r in row['launch']] + [
            ('12 exec batch', row['batch']['compileCalls'])]:
        print(f"| {phase} | {counters['wasmObs_records']} | {counters['wasmObs_sameKeyRecompiles']} | "
              f"{counters['wasmObs_samePCNewKeys']} | {counters['wasmObs_crossPCSameModule']} |")


if __name__ == '__main__':
    {'run': run, 'report': report}[sys.argv[1]]()
