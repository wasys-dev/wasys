# SPDX-License-Identifier: MIT
"""Compare separately built compiler PRs against one pinned Linux runtime."""
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import zipfile

from paired import ORDERS, check

ROOT = Path('development')
PINS = Path(__file__).with_name('codegen-builds.json')
SDK = dict(line.split() for line in Path(__file__).with_name('codegen-sdk.txt').read_text().splitlines())


def sha(data):
    return hashlib.sha256(data).hexdigest()


def fetch():
    pins = json.loads(PINS.read_text())
    build = json.loads((ROOT / 'build.json').read_text())
    api = 'repos/wasys-dev/wafex/actions/'
    for name, pin in pins.items():
        run = json.loads(subprocess.check_output(['gh', 'api', api + 'runs/' + str(pin['run'])]))
        if not (run['event'] == 'pull_request' and run['conclusion'] == 'success'
                and run['head_repository']['full_name'] == 'wasys-dev/wafex'
                and run['path'] == '.github/workflows/ci.yml' and run['head_sha'] == pin['head']):
            raise ValueError('unexpected compiler build: ' + name)
        archive = subprocess.check_output(['gh', 'api', api + 'artifacts/' + str(pin['id']) + '/zip'])
        if sha(archive) != pin['zip']:
            raise ValueError('compiler archive digest mismatch')
        with zipfile.ZipFile(io.BytesIO(archive)) as z:
            compiler = z.read('cir-compiler.wasm')
            assert sha(compiler) == pin['sha']
            assert z.read('cir-linux/revision.txt').decode().strip() == pin['revision']
            objects = {k:sha(z.read(k)) for k in sorted(z.namelist()) if k.endswith('.o')}
            if name == 'control':
                assert pin['revision'] == build['wafex']
                assert pin['sha'] == build['hashes']['compiler.wasm']
                control = objects
                assert set(control) == {'cir-linux/' + k + '.o' for k in ('cold','dispatch','codecache_adapter')}
            elif objects != control:
                raise ValueError('compiler needs a different embedded runtime: ' + name)
            (ROOT / (name+'.wasm')).write_bytes(compiler)
    build['codegen'] = pins
    (ROOT / 'build.json').write_text(json.dumps(build,indent=2)+'\n')


def run(group):
    build = json.loads((ROOT / 'build.json').read_text())
    pins = build['codegen']
    assert pins == json.loads(PINS.read_text())
    # Each SDK revision is built once, then used from its own offline consumer.
    # All four arms see the same kernel, executables and clean filesystem.
    assert list(pins) == ['control', 'trial', 'observe']
    variants = {'base':('off','memo'), 'observe':('on','memo'),
                'hybrid':('off','hybrid'), 'coverage':('on','hybrid')}
    arms = list(variants)
    if group == 'codegen1':
        arms.reverse()
    modes = [variants[a][1] for a in arms]
    rows = []
    with open('results.jsonl','x') as out:
        for arm, mode in zip(arms, modes, strict=True):
            source, expected = variants[arm]
            assert expected == mode
            codegen = 'observe' if source == 'on' else 'trial'
            rev = Path('packed',source,'unkernel.sha').read_text().strip()
            assert rev == SDK[source]
            subprocess.run(['cp','--reflink=auto','clean.ext4','fixed/test.ext4'],check=True)
            print('Booting',arm,mode,rev,flush=True)
            raw = subprocess.check_output(['timeout','160','node',f'consumer/{source}/run.mjs',
                                           'runtime','fixed','candidate'],
                                          env=dict(os.environ,PAIR_MODE=mode,PAIR_COMPILER=codegen,
                                                   WAFEX_CI_FORK_PC='1' if arm=='shadow' else '0'),text=True)
            row = json.loads(raw)
            assert row['mode'] == mode
            assert row['kernel'] == build['hashes']['upstream32.wasm' if mode=='upstream' else 'kernel32.wasm']
            if mode != 'upstream':
                assert row['compiler'] == pins[codegen]['sha']
            if mode == 'hybrid':
                ex = row['execution']
                assert ex['cold']['compileThrows'] == 0 and ex['stats']['promotedEntries'] > 0
                assert ex['linked']['branchHintsEnabled'] and ex['linked']['expandedEnabled']
                assert ex['coldMemo']['storageBytes'] <= 16 * 1024 * 1024
                assert not ex.get('modules') and not ex.get('declines')
            link = row['execution']['linked']
            assert link['branchHintsEnabled'] == (mode == 'hybrid')
            assert row['batch']['count'] == 12 and row['batch']['elapsedMs'] > 0
            assert link['moduleOutputs'] > 0
            assert link['moduleOutputs'] + link['branchRequests'] <= row['execution']['calls']
            assert link['shortBlocks'] and link['shortHits'] > 0
            coverage = row['execution'].get('pcCoverage')
            if source == 'on':
                assert coverage['bytes'] <= 16*1024*1024 and coverage['records'] > 0
                assert coverage['storageDrops'] == coverage['invalid'] == 0
                assert sum(c['records'] for c in coverage['byStatus']) == coverage['records']
                assert coverage['records'] + coverage['stagedSkipped'] + coverage['singleStep'] + coverage['pageDeclined'] == link['moduleOutputs']
                assert coverage['otherPC'] > 0 and row['batch']['compileCalls']['pc_otherPC'] > 0
                assert coverage['records'] > coverage['byStatus'][0]['records']
            else:
                assert coverage is None
            assert link['bytes'] <= (32 if mode == 'hybrid' else 8)*1024*1024
            assert [r['round'] for r in row['launch']] == list('ABCD')
            assert all(r['correct'] and r['exitStatus']==0 for r in row['launch'])
            row.update(arm=arm,sdk=rev)
            print(json.dumps(row,separators=(',',':')),file=out,flush=True)
            rows.append(row)
    ORDERS[group] = ' '.join(modes)
    check(rows,group)

if __name__ == '__main__':
    if sys.argv[1] == 'fetch':
        fetch()
    else:
        run(sys.argv[1])
