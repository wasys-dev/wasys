# SPDX-License-Identifier: MIT
"""Read six unpacked start{0..5}/ Linux job artifacts; all times in ms."""
import json
from pathlib import Path
from statistics import median
import sys
from startup import ARMS, sequence, validate


def report(root):
    dirs = [root / f'start{i}' for i in range(6)]
    for proof in ('development/build.json', 'packed/current/SHA256SUMS', 'packed/current/unkernel.sha'):
        assert len({(d / proof).read_bytes() for d in dirs}) == 1, proof
    groups = []
    for index, d in enumerate(dirs):
        training, diagnostic, *rows = [json.loads(line) for line in (d / 'results.jsonl').read_text().splitlines()]
        assert training['arm'] == 'record'
        assert diagnostic['arm']=='diagnose'
        print('trace matches', diagnostic['matches'])
        assert [r['arm'] for r in rows] == sequence(index)
        for r in [training, diagnostic, *rows]:
            validate(r)
            assert r['sdk'] == (d / 'packed/current/unkernel.sha').read_text().strip()
            assert r['trainDigest'] == training['trainDigest']
            if r['arm'] in ('warm','cached'):
                assert r['traceLength'] == training['traceLength']
        groups.append({r['arm']:r for r in rows})
    print('median of six boots per arm across six runner jobs')
    print('metric', *ARMS)
    fields = ['times.prepare','times.prompt','times.allIn','times.kernelCompile',
              'times.compilerRead','times.compilerCompile','times.modulesReady',
              'times.compilerInit','times.replay','times.boot',
              'firstCompile.coldCalls','firstCompile.jitCalls','firstCompile.coldMs',
              'firstCompile.jitMs','firstCompile.coldHits','firstCompile.jitHits',
              'firstCompile.bytes','firstInstall.installs','firstInstall.installMs']
    for field in fields:
        section, key = field.split('.')
        print(field, *(round(median(row[a][section].get(key,0) for row in groups),3) for a in ARMS))
    for a,b in zip(ARMS,ARMS[1:]):
        ratios = [row[b]['times']['prompt']/row[a]['times']['prompt'] for row in groups]
        saved = [row[a]['times']['prompt']-row[b]['times']['prompt'] for row in groups]
        print(a,'to',b,'ms saved',round(median(saved),2),'ratio',round(median(ratios),4),
              'faster',sum(1 for x in ratios if x<1),'of',len(ratios))
    for arm in ARMS:
        print(arm,'prompt ms',*(round(row[arm]['times']['prompt'],2) for row in groups))


if __name__ == '__main__':
    report(Path(sys.argv[1]))
