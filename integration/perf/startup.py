# SPDX-License-Identifier: MIT
"""Counterbalanced fresh Node processes. Training bytes never leave a runner."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

ARMS = ['cold', 'short', 'medium', 'long', 'warm', 'cached']


def sequence(index):
    # Each treatment occurs once at each position across six jobs.
    return [ARMS[(index + i) % 6] for i in (0, 1, 5, 2, 4, 3)]


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def validate(row):
    assert row['node'] == 'v25.9.0' and row['closed'] and row['compilerClosed']
    assert row['code'] == row['active'] == 0 and row['installed'] == row['released'] > 0
    assert row['insns'] > 0 and row['firstInstall']['installs'] > 0
    c = row['firstCompile']
    assert c['calls'] + c['hits'] > 0
    if row['arm'] == 'cached':
        assert c['entries'] > 0 and c['bytes'] > 0
    else:
        assert c['hits'] == 0
    if row['arm'] in ('warm','cached'):
        assert row['traceLength'] > 0 and row['times']['replay'] > 0
    assert abs(row['times']['prompt'] + row['times']['prepare'] - row['times']['allIn']) < 0.001


def run(index):
    build = json.loads(Path('development/build.json').read_text())
    for file in ['kernel32.wasm', 'compiler.wasm']:
        assert sha(Path('development', file)) == build['hashes'][file]
    sdk = Path('packed/current/unkernel.sha').read_text().strip()
    assert sdk == 'c847e14e907324cabb938ecfa26d11eaa2a9eed7'
    disk = 'runtime/alpine.ext4'
    training = Path('training.bin')
    with open('results.jsonl','x') as out:
        for arm in ['record', 'diagnose', *([] if os.environ.get('CIR_OUTPUT_AUDIT') else sequence(index))]:
            subprocess.run(['cp','--reflink=auto',disk,'disk.ext4'], check=True)
            r = json.loads(subprocess.check_output(['timeout','100','node','consumer/current/startup.mjs',arm]))
            assert r['arm'] == arm
            validate(r)
            if arm == 'record':
                length = r['traceLength']
                trace = sha(training)
            if arm in ('warm','cached'):
                assert r['traceLength'] == length and sha(training) == trace
            if arm in ('short','medium','long'):
                assert r['traceLength'] == dict(short=32,medium=128,long=512)[arm]
            r.update(trainDigest=trace,sdk=sdk)
            print(json.dumps(r,separators=(',',':')),file=out,flush=True)
            print(arm,round(r['times']['prompt'],1),r['firstCompile']['hits'],r['closed'],flush=True)
    training.unlink()
    for size in (32,128,512):
        Path(f'training-{size}.bin').unlink()


if __name__ == '__main__':
    run(int(sys.argv[1][-1]))
