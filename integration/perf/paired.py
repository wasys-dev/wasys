# SPDX-License-Identifier: MIT
"""Counterbalanced comparisons on fresh Linux disks, one Node process per boot."""
import hashlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys

ORDERS = {
    'first': 'upstream jit hybrid memo memo hybrid jit upstream',
    'second': 'jit memo upstream hybrid hybrid upstream memo jit',
    'exceptions': 'jit hybrid hybrid jit',
}
MODES = ['upstream', 'jit', 'memo', 'hybrid']


def check(rows, group, *, labels=13):
    if [r['mode'] for r in rows] != ORDERS[group].split():
        raise ValueError('incomplete or misordered Linux comparison')
    for r in rows:
        if not (r['node'] == 'v25.9.0' and r['closed'] and r['exit'] == 0
                and r['executables'] == rows[0]['executables']
                and len(r['measurements']) == 24 and r.get('remap')):
            raise ValueError('inconsistent workloads or incomplete boot')
        if r['mode'] == 'upstream':
            if not (r['execution']['compiled'] and not r['execution']['failed'] and r['compiler'] is None):
                raise ValueError('no upstream JIT activity')
        else:
            ex = r['execution']
            if not (r['active'] == 0 and r['installed'] == r['released'] > 0 and
                    (ex['stats']['insnsExecuted'] > 0) == (r['mode'] == 'hybrid')):
                raise ValueError('missing execution proof')
        if group == 'exceptions':
            if not (r['division'] and r['alignment'] and len(r['simdProbe']) == 2):
                raise ValueError('missing Linux trap probes')
        elif not (len(r['isaSamples']) == labels and all(len(a) == 17 for a in r['isaSamples'].values())
                  and len(r['userland']) == len(r['userlandPipeline']) == 2):
            raise ValueError('missing results')


def run(group):
    rows = []
    root = Path('development')
    h = json.loads((root / 'build.json').read_text())['hashes']
    for file in ['upstream32.wasm', 'kernel32.wasm', 'compiler.wasm']:
        if hashlib.sha256((root / file).read_bytes()).hexdigest() != h[file]:
            raise ValueError(file)
    with open('results.jsonl', 'x') as out:
        for mode in ORDERS[group].split():
            subprocess.run(['cp', '--reflink=auto', 'clean.ext4', 'fixed/test.ext4'], check=True)
            print('Booting', mode, flush=True)
            result = subprocess.check_output(['timeout', '160', 'node', 'consumer/run.mjs',
                                              'runtime', 'fixed', 'candidate'],
                                             env=dict(os.environ, PAIR_MODE=mode), text=True)
            row = json.loads(result)
            if row['kernel'] != h['upstream32.wasm' if mode == 'upstream' else 'kernel32.wasm']:
                raise ValueError('kernel mismatch')
            if mode != 'upstream' and row['compiler'] != h['compiler.wasm']:
                raise ValueError('compiler mismatch')
            rows.append(row)
            print(result.strip(), file=out, flush=True)
            print('poweroff', mode, round(row['promptMs']), row['execution'].get('calls'), flush=True)
    check(rows, group)


def report(paths):
    rows = []
    for path, group in zip(paths, ['first', 'second'], strict=True):
        series = [json.loads(s) for s in Path(path).read_text().splitlines()]
        check(series, group)
        rows.extend(series)
    for field in ('kernel', 'compiler', 'executables'):
        for stock in (True, False):
            if len({str(r[field]) for r in rows if (r['mode']=='upstream') == stock}) != 1:
                raise ValueError('input mismatch: ' + field)
    if any(r['executables'] != rows[0]['executables'] for r in rows):
        raise ValueError('different ELF bytes')
    metrics = {'shell': lambda r:r['promptMs']}
    for k in ['userland','userlandPipeline']:
        for i in range(2):
            metrics[k+str(i)] = lambda r,k=k,i=i:r[k][i]['elapsedMs']
    for key in rows[0]['isaSamples']:
        metrics[key] = lambda r,k=key:statistics.median(r['isaSamples'][k][8:])/1e6
    for label in ['FIXED_COPY','FIXED_SEARCH']:
        for size in ['4096','65536']:
            metrics[label+size] = lambda r,l=label,s=size:statistics.median(
                int(x['ns']) for x in r['measurements'] if x['kind']==l
                and x['phase']=='repeat' and x['bytes']==s)/1e6
    print('milliseconds', *MODES, 'hybrid/upstream (paired median)')
    for name, fn in metrics.items():
        times = {mode:[fn(r) for r in rows if r['mode']==mode] for mode in MODES}
        ratios = [x/y for x,y in zip(times['hybrid'],times['upstream'],strict=True)]
        print(name, *(round(statistics.median(times[m]),4) for m in MODES), round(statistics.median(ratios),3))


if __name__ == '__main__':
    if sys.argv[1] == 'report':
        report(sys.argv[2:])
    else:
        run(sys.argv[1])
