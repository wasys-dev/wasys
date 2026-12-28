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
    assert list(pins) == ['control', 'factorial']
    variants = {a:(a,'factorial') for a in ('base','early','reloc','combined')}
    assert len(variants) == 4
    arms = [list(variants)[(int(group[-1]) + i) % 4] for i in (0,1,3,2)]
    modes = ['hybrid'] * len(arms)
    rows = []
    with open('results.jsonl','x') as out:
        for arm, mode in zip(arms, modes, strict=True):
            source, codegen = variants[arm]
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
                if codegen == 'factorial':
                    s, m, c = ex['preRA'], ex['relocationMemo'], ex['cold']
                    treatment = list(variants).index(arm)
                    assert s['ciMode'] == treatment and s['mode'] == (treatment & 1)
                    assert s['reuseHits'] == s['reuseStores'] == 0 and s['totalFrontendDecodes'] > 0
                    assert c['relocationShadowChecks'] == c['relocationShadowFailures'] == 0
                    if treatment & 1:
                        assert s['exportHits'] > 0 and s['totalRARuns'] < s['totalFrontendDecodes']
                    else:
                        assert s['exportHits'] == s['exportDeclines'] == 0
                    if treatment & 2:
                        assert m['bytes'] <= 4 * 1024 * 1024 and m['entries'] <= 4096
                    else:
                        assert m is None and c['relocationHits'] == 0
                    print(arm, s, c['relocationHits'], flush=True)
                # This compiler must never export relocation metadata after RA.
                if arm == 'reloc':
                    assert c['relocationHits'] == 0 and m['entries'] == 0
                if arm == 'combined':
                    assert c['relocationHits'] > 0
            row.update(arm=arm,sdk=rev)
            print(json.dumps(row,separators=(',',':')),file=out,flush=True)
            rows.append(row)
    ORDERS[group] = ' '.join(modes)
    check(rows,group)
    if group == 'codegen0':
        # No shadow checks in timed samples. Require a separate fresh VM to
        # independently compile both sides of each relocation before execution.
        subprocess.run(['cp','--reflink=auto','clean.ext4','fixed/test.ext4'],check=True)
        row = json.loads(subprocess.check_output([
            'timeout','180','node','consumer/combined/run.mjs','runtime','fixed','candidate'],
            env=dict(os.environ,PAIR_MODE='hybrid',PAIR_COMPILER='factorial',
                     WAFEX_CI_PRE_ONLY_SHADOW='1'),text=True))
        ORDERS['verify'] = 'hybrid'
        check([row],'verify')
        assert row['executables'] == rows[0]['executables']
        assert row['compiler'] == pins['factorial']['sha'] and row['kernel'] == rows[0]['kernel']
        ex = row['execution']
        c, m = ex['cold'], ex['relocationMemo']
        Path('attribution.json').write_text(json.dumps(row,indent=2))
        assert ex['preRA']['ciMode'] == 3 and ex['preRA']['mode'] == 1
        assert c['relocationShadowFailures'] == c['compileThrows'] == 0
        assert c['preRAProducers'] > 0 and c['relocationHits'] > 0
        assert c['preRAComparisons'] == c['relocationShadowChecks'] == m['hits'] > 0
        print('Verified independent Pre-RA recompilations', c['preRAComparisons'], flush=True)


if __name__ == '__main__':
    if sys.argv[1] == 'fetch':
        fetch()
    else:
        run(sys.argv[1])
