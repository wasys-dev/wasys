# SPDX-License-Identifier: MIT
"""Pinned real Linux coverage for the experimental multi-exit linked compiler."""
import hashlib
import io
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys
import zipfile

HERE = Path(__file__).resolve().parent
SDK = '09cb6829f61445daf91311da97a41d4a85943815'
ORDERS = {'forward': ('off', 'shadow', 'replay-fast'),
          'reverse': ('replay-fast', 'shadow', 'off')}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def api(path):
    return subprocess.check_output(['gh', 'api', 'repos/wasys-dev/wafex/actions/' + path])


def compiler(pin, event):
    run = json.loads(api('runs/' + str(pin['run'])))
    if not (run['event'] == event and run['conclusion'] == 'success' and
            run['head_repository']['full_name'] == 'wasys-dev/wafex' and
            run['path'] == '.github/workflows/ci.yml' and run['head_sha'] == pin['head']):
        raise ValueError('unexpected compiler build')
    archive = api('artifacts/' + str(pin['id']) + '/zip')
    if digest(archive) != pin['zip']:
        raise ValueError('compiler archive digest mismatch')
    with zipfile.ZipFile(io.BytesIO(archive)) as z:
        data = z.read('cir-compiler.wasm')
        if digest(data) != pin['sha'] or z.read('cir-linux/revision.txt').decode().strip() != pin['revision']:
            raise ValueError('compiler contents mismatch')
        objects = {k: digest(z.read(k)) for k in z.namelist() if k.endswith('.o')}
    return data, objects


def fetch():
    pin = json.loads((HERE / 'linked-multiexit-build.json').read_text())
    control = json.loads((HERE / 'codegen-builds.json').read_text())['control']
    build_path = Path('development/build.json')
    build = json.loads(build_path.read_text())
    if control['revision'] != build['wafex'] or control['sha'] != build['hashes']['compiler.wasm']:
        raise ValueError('control does not match the Linux runtime')
    _, original_objects = compiler(control, 'pull_request')
    data, objects = compiler(pin, 'workflow_dispatch')
    if objects != original_objects or set(objects) != {'cir-linux/' + k + '.o' for k in
                                                       ('cold', 'dispatch', 'codecache_adapter')}:
        raise ValueError('embedded runtime differs from Linux control')
    Path('development/trialPC.wasm').write_bytes(data)
    build['linkedMultiExit'] = pin
    build_path.write_text(json.dumps(build, indent=2) + '\n')


def check(row, arm, build):
    assert row['mode'] == 'hybrid' and row['node'] == 'v25.9.0'
    assert row['closed'] and row['exit'] == 0 and row['active'] == 0
    assert row['installed'] == row['released'] > 0
    assert row['kernel'] == build['hashes']['kernel32.wasm']
    assert row['compiler'] == build['linkedMultiExit']['sha']
    assert row['batch']['count'] == 12 and row['batch']['elapsedMs'] > 0
    for key in ('userland', 'userlandPipeline', 'launch', 'linkedPair'):
        assert row[key] and all(r['correct'] and r['exitStatus'] == 0 for r in row[key])
    ex = row['execution']
    assert ex['stats']['promotedEntries'] > 0 and ex['cold']['compileThrows'] == 0
    if arm == 'shadow':
        s = ex['pcShadow']
        assert s and s['mismatches'] == s['invalid'] == 0 and s['matches'] > 0
        assert s['shapes']['calls'] > 0
        assert s['shapes']['multiExitMatches'] <= s['shapes']['multiExit']
        r = s['rejectedPairs']
        assert 0 <= r['entries'] <= 4096 and 0 <= r['bytes'] <= 4194304
        assert 0 <= r['crossPC'] <= s['shapes']['calls']
        assert 0 <= r['leaTail'] <= r['byOp'].get('EntrypointOffset', 0)
        assert sum(r['byOp'].values()) == sum(r['byStatus'].values()) == r['crossPC']
        for op, counts in r['byOpEntry'].items():
            assert op in ('InlineConstant', 'EntrypointOffset')
            assert sum(counts.values()) == r['byOp'][op]
    else:
        assert ex['pcShadow'] is None
    if arm == 'replay-fast':
        assert ex['pcReplay']['hits'] == ex['linked']['replayedOutputs'] > 0
        assert ex['pcReplay']['bytes'] <= 4 * 1024 * 1024
    else:
        assert ex['pcReplay'] is None and ex['linked']['replayedOutputs'] == 0


def run(group):
    build = json.loads(Path('development/build.json').read_text())
    assert Path('packed/sdk/unkernel.sha').read_text().strip() == SDK
    assert digest(Path('development/trialPC.wasm').read_bytes()) == build['linkedMultiExit']['sha']
    with open('results.jsonl', 'x') as out:
        for arm in ORDERS[group]:
            subprocess.run(['cp', '--reflink=auto', 'clean.ext4', 'fixed/test.ext4'], check=True)
            print('Booting', group, arm, flush=True)
            raw = subprocess.check_output(['timeout', '240', 'node', 'consumer/run.mjs',
                                           'runtime', 'fixed', 'candidate'], text=True,
                env=dict(os.environ, PAIR_MODE='hybrid', PAIR_COMPILER='trialPC',
                         WAFEX_LINKED_PC=arm, WAFEX_LINKED_TIMING='0'))
            row = json.loads(raw)
            check(row, arm, build)
            row.update(arm=arm, sdk=SDK)
            print(json.dumps(row, separators=(',', ':')), file=out, flush=True)
            print('Completed', arm, 'JIT calls', row['execution']['calls'], flush=True)


def report(root):
    groups = []
    for group, order in ORDERS.items():
        paths = list(root.glob('*-' + group + '/results.jsonl'))
        if len(paths) != 1:
            raise ValueError('expected one Linux result for ' + group)
        build = json.loads((paths[0].parent / 'development/build.json').read_text())
        rows = [json.loads(line) for line in paths[0].read_text().splitlines()]
        assert [r['arm'] for r in rows] == list(order)
        for row in rows:
            check(row, row['arm'], build)
            assert row['sdk'] == SDK
        groups.append({r['arm']: r for r in rows})
    rows = [r for g in groups for r in g.values()]
    for key in ('kernel', 'compiler', 'executables', 'linkedHash'):
        assert len({json.dumps(r[key], sort_keys=True) for r in rows}) == 1
    print('## Hybrid Linux linked PC multi-exit')
    print('Shadow includes a full IR observation scan; its time is diagnostic only.\n')
    print('| Round | Arm | Userland + pipeline ms | Batch ms | JIT calls | Replay hits |')
    print('|---|---|---:|---:|---:|---:|')
    def userland(r):
        return sum(v['elapsedMs'] for key in ('userland', 'userlandPipeline') for v in r[key])
    for group, values in zip(ORDERS, groups, strict=True):
        for arm in ORDERS[group]:
            r = values[arm]
            ex = r['execution']
            print(f"| {group} | {arm} | {userland(r):.1f} | {r['batch']['elapsedMs']:.1f} | "
                  f"{ex['calls']} | {ex['linked']['replayedOutputs']} |")
        print('Shadow coverage:', json.dumps(values['shadow']['execution']['pcShadow']['shapes'], sort_keys=True))
        print('Exact cross-PC rejections:', json.dumps(values['shadow']['execution']['pcShadow']['rejectedPairs'], sort_keys=True))
    ratios = [userland(g['replay-fast']) / userland(g['off']) for g in groups]
    print(f'Paired median replay-fast/off userland + pipeline: {statistics.median(ratios):.3f}x')


if __name__ == '__main__':
    if sys.argv[1] == 'fetch':
        fetch()
    elif sys.argv[1] == 'report':
        report(Path(sys.argv[2]))
    else:
        run(sys.argv[1])
