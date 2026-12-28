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
    limits = {'base':32, 'small':16, 'medium':48, 'large':64}
    if list(pins) == ['control', 'capacity']:
        variants = {a:('trace','capacity') for a in limits}
    elif list(pins) == ['control', 'proof']:
        variants = {'base':('current','control'), 'unfiltered':('unfiltered','proof'),
                    'shadow':('shadow','proof'), 'reuse':('reuse','proof')}
    elif list(pins) == ['control', 'prera', 'refresh']:
        variants = {'base':('early','prera'), 'refresh':('early','refresh'),
                    'session':('session','prera'), 'filtered':('session','refresh')}
    elif list(pins) == ['control', 'prera', 'onepass', 'moved']:
        # Compare each change to its parent with the same SDK and flags.
        variants = {'base':('early','prera'), 'onepass':('early','onepass'),
                    'session':('session','prera'), 'moved':('session','moved')}
    elif list(pins) == ['control', 'prera']:
        variants = {'base':('current','control'), 'off':('off','prera'),
                    'early':('early','prera'), 'session':('session','prera')}
    elif list(pins) == ['control', 'factorial']:
        # Every arm uses the same compiler, including the off/off baseline.
        variants = {a:(a,'factorial') for a in ('base','early','reloc','combined')}
    else:
        variants = {arm:('current',arm) for arm in pins}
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
            overrides = {'WAFEX_CI_LINKED_MIB':str(limits[arm])} if codegen == 'capacity' else {}
            raw = subprocess.check_output(['timeout','160','node',f'consumer/{source}/run.mjs',
                                           'runtime','fixed','candidate'],
                                          env=dict(os.environ,**overrides,PAIR_MODE=mode,PAIR_COMPILER=codegen,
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
                if source in ('shadow','reuse','unfiltered'):
                    m, cold = ex['relocationMemo'], ex['cold']
                    assert m['bytes'] <= 4 * 1024 * 1024 and m['entries'] <= 4096
                    assert cold['relocationShadowFailures'] == 0
                    assert cold['relocationShadowChecks'] == (m['hits'] if source == 'shadow' else 0)
                    print(arm, m, cold['relocationHits'], flush=True)
                if codegen == 'capacity':
                    linked = ex['linked']
                    assert linked['maxEntries'] == 16384
                    assert linked['bytes'] <= linked['maxPayloadBytes'] == limits[arm] * 1024 * 1024
                    assert linked['evictionObservation'] is None and 'wasmCompileTiming' not in ex
                    assert ex['preRA']['mode'] == 3 and ex['preRA']['reuseHits'] > 0
                if codegen in ('prera','onepass','moved','refresh'):
                    stats = ex['preRA']
                    assert stats['mode'] == {'off':0, 'early':1, 'session':3}[source]
                    assert stats['totalFrontendDecodes'] > 0
                    if source == 'off':
                        assert stats['exportHits'] == stats['exportDeclines'] == 0
                    if source != 'session':
                        assert stats['reuseHits'] == stats['reuseStores'] == 0
                    print(arm, stats, flush=True)
            row.update(arm=arm,sdk=rev)
            print(json.dumps(row,separators=(',',':')),file=out,flush=True)
            rows.append(row)
    ORDERS[group] = ' '.join(modes)
    check(rows,group)
    if group == 'codegen0' and 'trace' in SDK and ('prera' in pins or 'capacity' in pins):
        # A separate boot keeps timing probes and byte comparisons outside
        # every performance sample, including the session treatment.
        assert Path('packed/trace/unkernel.sha').read_text().strip() == SDK['trace']
        subprocess.run(['cp','--reflink=auto','clean.ext4','fixed/test.ext4'],check=True)
        trace_pin = 'capacity' if 'capacity' in pins else ('refresh' if 'refresh' in pins else 'prera')
        trace = json.loads(subprocess.check_output([
            'timeout','160','node','consumer/trace/run.mjs','runtime','fixed','candidate'],
            env=dict(os.environ, PAIR_MODE='hybrid', PAIR_COMPILER=trace_pin,
                     WAFEX_CI_COLD_PAIRING='1', WAFEX_CI_WASM_COMPILE_TIMING='1'),text=True))
        assert trace['compiler'] == pins[trace_pin]['sha'] and trace['kernel']==rows[0]['kernel']
        assert trace['executables']==rows[0]['executables'] and trace['closed'] and trace['exit']==0
        ex = trace['execution']
        assert ex['preRA']['mode']==3 and ex['cold']['compileThrows']==0
        pairs, timing = ex['pairing'], ex['wasmCompileTiming']
        jit = timing['jit']
        for name in ('byFrontendReuse', 'byLinkConfig'):
            for metric in ('calls','timedCalls','elapsedMs'):
                assert abs(sum(b[metric] for b in jit[name].values()) - jit[metric]) < 1e-5
        print('Outside timing: immediate fallback pairs',pairs,flush=True)
        print('Compiler attribution',timing,flush=True)
        if 'capacity' in pins:
            linked = ex['linked']
            obs = linked['evictionObservation']
            assert linked['maxPayloadBytes'] == 32*1024*1024 and obs['recentKeys'] <= 16384
            assert sum(sum(obs[k].values()) for k in ('singlePage','twoPage')) == linked['jitMissKeyAbsent']
            print('Previously evicted keys (not proof of reusable code)', obs, flush=True)
        Path('attribution.json').write_text(json.dumps({
            'preRA':ex['preRA'], 'pairing':pairs, 'timing':timing, 'linked':ex['linked'],
            'sdk':SDK['trace'], 'compiler':trace['compiler'], 'kernel':trace['kernel']
        },indent=2)+'\n')
        assert pairs['pairs'] > 0 and timing['preRAShortCircuit']['timedCalls'] > 0
    for row in rows:
        if row['arm'] == 'shadow':
            fork = row['execution']['cold']['forkPC']
            print('Parent/child mapping observations', fork, flush=True)
            dest = fork['destination']
            if not (fork['source']['stored'] and fork['sourceToDestinationStaged'] == 1
                    and dest['lookupHits'] == 1 and dest['lookupMisses'] >= 1
                    and dest['relocationStaged'] == 1 and dest['stageSucceeded'] >= 2):
                raise ValueError('Missing or unexpected relocated parent-to-child stage')
        if row['arm'] in ('shadow','reuse','unfiltered','reloc','combined') and not row['execution']['cold']['relocationHits']:
            raise ValueError('No relocated draft staged: ' + row['arm'])
        needs_export = 'capacity' in pins or row['arm'] in ('early','session','onepass','moved','refresh','filtered') or (
            row['arm'] == 'base' and ('onepass' in pins or 'refresh' in pins))
        if needs_export and not row['execution']['preRA']['exportHits']:
            raise ValueError('Pre-RA was enabled but never executed')
        if row['arm'] in ('session','moved','filtered') and not row['execution']['preRA']['reuseHits']:
            raise ValueError('Front-end session had no matching JIT consumer')


if __name__ == '__main__':
    if sys.argv[1] == 'fetch':
        fetch()
    else:
        run(sys.argv[1])
