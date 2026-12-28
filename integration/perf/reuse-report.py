# SPDX-License-Identifier: MIT
from pathlib import Path
import sys,json,statistics
from reuse import order,ARMS,ORDERS,check

def report(root):
    dirs = [root/f'reuse{i}' for i in range(4)]
    revisions = dict(line.split() for line in Path(__file__).with_name('reuse-revisions.txt').read_text().splitlines())
    builds = {(d/'development/build.json').read_bytes() for d in dirs}
    if len(builds)!=1:
        raise ValueError('different Wasm build manifests')
    hashes = json.loads(builds.pop())['hashes']
    series=[]
    for d in dirs:
        rows=[json.loads(line) for line in (d/'results.jsonl').read_text().splitlines()]
        arms=order(d.name)
        assert [r['arm'] for r in rows]==arms
        ORDERS[d.name]=' '.join('upstream' if a=='upstream' else 'hybrid' for a in arms)
        check(rows,d.name,labels=12)
        for r in rows:
            stock = r['arm']=='upstream'
            assert r['sdk']==revisions['base' if stock else r['arm']]
            assert r['kernel']==hashes['upstream32.wasm' if stock else 'kernel32.wasm']
            assert stock or r['compiler']==hashes['compiler.wasm']
        series.append({r['arm']:r for r in rows})
    assert all(r['executables']==series[0]['base']['executables'] for boot in series for r in boot.values())
    for a in revisions:
        assert len({(d/f'packed/{a}/SHA256SUMS').read_bytes() for d in dirs})==1
    median=statistics.median
    print('metric',*ARMS)
    funcs={'shell':lambda r:r['promptMs'],'RSS_MiB':lambda r:r['resources']['peakKiB']/1024}
    for key in ['userland','userlandPipeline']:
        for i in range(2):
            funcs[key+str(i)]=lambda r,k=key,i=i:r[k][i]['elapsedMs']
    funcs['fourCommands']=lambda r:sum(x['elapsedMs'] for k in ('userland','userlandPipeline') for x in r[k])
    for k in series[0]['base']['isaSamples']:
        funcs[k]=lambda r,k=k:median(r['isaSamples'][k][8:])/1e6
    for kind in ['FIXED_COPY','FIXED_SEARCH']:
        for size in ['4096','65536']:
            funcs[kind+size]=lambda r,k=kind,s=size:median(int(x['ns']) for x in r['measurements'] if x['kind']==k and x['phase']=='repeat' and x['bytes']==s)/1e6
    for name,fn in funcs.items():
        print(name,*(round(median(fn(run[a]) for run in series),4) for a in ARMS))
    for name in ['shell','fourCommands','userland0','userland1','userlandPipeline0','userlandPipeline1','RSS_MiB']:
        fn=funcs[name]
        print(name,'pair ratios vs base',*(round(median(fn(run[a])/fn(run['base']) for run in series),4) for a in ARMS))
        print('    vs upstream',*(round(median(fn(run[a])/fn(run['upstream']) for run in series),4) for a in ARMS))
        print('    modules / expanded',*[round(fn(run['modules'])/fn(run['expanded']),4) for run in series])
    print('counters',*ARMS[1:])
    for path in ['calls','cold.compileCalls','stats.insnsExecuted','stats.promotedEntries','stats.evictions',
        'linked.hits','linked.twoPageHits','linked.branchHintHits','linked.jitMissKeyAbsent',
        'linked.jitMissInputChanged','linked.jitMissContextChanged','linked.capacityEvictions',
        'coldMemo.capacityEvictions','coldMemo.samePcByteChanges','coldMemo.parameterMismatches',
        'modules.hits','modules.misses','modules.evictions']:
        def value(r):
            d=r['execution']
            for key in path.split('.'):
                d=(d or {}).get(key)
            return d if d is not None else -1
        print(path,*(median(value(run[a]) for run in series) for a in ARMS[1:]))
    for x in ('jit','coldCompiles','moduleMisses','moduleHits'):
        print('pipeline B second',x,*(median(run[a]['userlandPipeline'][1]['compileCalls'][x] for run in series) for a in ARMS[1:]))
if __name__=='__main__':
    report(Path(sys.argv[1]))
