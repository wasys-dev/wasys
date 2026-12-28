# SPDX-License-Identifier: MIT
"""Run real Linux boots, with separate diagnostic and unmodified timing runs."""
import hashlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys

ORDERS = {
    'a': [('control', True), ('candidate', True),
          ('control', False), ('candidate', False), ('candidate', False), ('control', False)],
    'b': [('candidate', True), ('control', True),
          ('candidate', False), ('control', False), ('control', False), ('candidate', False)],
}


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def check(rows, group):
    if [(r['arm'], r['diagnostic']) for r in rows] != ORDERS[group]:
        raise ValueError('incomplete or misordered runs')
    for r in rows:
        if not (r['mode'] == 'jit' and r['exit'] == 0 and r['closed']
                and r['active'] == 0 and r['installed'] == r['released'] > 0
                and r['callReturn']['exitStatus'] == 0 and r['callReturn']['elapsedMs'] > 0
                and r['executables'] == rows[0]['executables'] and r['kernel'] == rows[0]['kernel']):
            raise ValueError('inconsistent Linux run')
        c = r.get('coverage')
        if r['diagnostic']:
            if not c or not c['targetCompiles'] or not c['targetInstalls'] or not c['targetModules']:
                raise ValueError('diagnostic hook did not observe the fixture')
            if r['arm'] == 'candidate':
                if not (c['compiledTrees'] > 0 and c['roots'] >= 10000
                        and c['hits'] >= 10000 and c['misses'] == 1):
                    raise ValueError('candidate did not exercise both matched and rewritten returns')
            elif c['compiledTrees'] or c['roots'] or c['hits']:
                raise ValueError('control unexpectedly matched the new lowering')
        elif c is not None:
            raise ValueError('timing run must be uninstrumented')


def run(group):
    build = json.loads(Path('development/build.json').read_text())
    pins = json.loads(Path('integration/perf/codegen-builds.json').read_text())
    if build['codegen'] != pins:
        raise ValueError('compiler pins changed')
    rows = []
    with open('results.jsonl', 'x') as out:
        for arm, diagnostic in ORDERS[group]:
            subprocess.run(['cp', '--reflink=auto', 'clean.ext4', 'fixed/test.ext4'], check=True)
            env = dict(os.environ, PAIR_MODE='jit', PAIR_COMPILER=arm, CIR_CALL_RETURN='1',
                       CALL_RETURN_COVERAGE='1' if diagnostic else '0', CALL_RETURN_EXPECT=arm)
            print('Booting', arm, 'diagnostic' if diagnostic else 'timed', flush=True)
            raw = subprocess.check_output(['timeout', '160', 'node', 'consumer/run.mjs',
                                           'runtime', 'fixed', 'candidate'], env=env, text=True)
            row = json.loads(raw)
            if (row['compiler'] != pins[arm]['sha']
                    or row['kernel'] != build['hashes']['kernel32.wasm']
                    or row['executables'] != [digest('fixed/call-return')]):
                raise ValueError('unverified input')
            row.update(arm=arm, diagnostic=diagnostic)
            rows.append(row)
            print(json.dumps(row, separators=(',', ':')), file=out, flush=True)
            print('Result', arm, row['callReturn'], row.get('coverage'), flush=True)
    check(rows, group)


def report(root):
    all_rows = []
    for group in ORDERS:
        paths = list(Path(root).glob('**/' + group + '/results.jsonl'))
        if len(paths) != 1:
            raise ValueError('missing or duplicate group ' + group)
        rows = [json.loads(line) for line in paths[0].read_text().splitlines()]
        check(rows, group)
        all_rows.extend(rows)
    for key in ('kernel', 'executables'):
        if len({json.dumps(r[key]) for r in all_rows}) != 1:
            raise ValueError('cross-runner mismatch: ' + key)
    for arm in ('control', 'candidate'):
        if len({r['compiler'] for r in all_rows if r['arm'] == arm}) != 1:
            raise ValueError('compiler mismatch: ' + arm)
    print('## CALL/RET partition on Linux\n')
    print('| Runner | Control ms | Candidate ms | Candidate/control | Diagnostic roots | Hits | Misses |')
    print('| --- | ---: | ---: | ---: | ---: | ---: | ---: |')
    for group in ORDERS:
        rows = all_rows[list(ORDERS).index(group)*6:][:6]
        times = {a:statistics.median(r['callReturn']['elapsedMs'] for r in rows
                                     if r['arm'] == a and not r['diagnostic'])
                 for a in ('control', 'candidate')}
        c = next(r['coverage'] for r in rows if r['arm'] == 'candidate' and r['diagnostic'])
        print(f"| {group} | {times['control']:.3f} | {times['candidate']:.3f} | "
              f"{times['candidate']/times['control']:.3f} | {c['roots']} | {c['hits']} | {c['misses']} |")
    print('\nTiming includes Linux process launch and shell acknowledgement. '
          'Diagnostic runs rewrite only recognized fixture Wasm and are excluded from timings.')


if __name__ == '__main__':
    if sys.argv[1] == 'report':
        report(sys.argv[2])
    else:
        run(sys.argv[1])
