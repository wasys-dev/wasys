#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Validate four rotated same-runner rounds and render their paired effects."""
import json
import math
from pathlib import Path
import statistics
import sys

from paired import ORDERS, check


def number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value if math.isfinite(value) and value >= 0 else None


def field(obj, *keys):
    for key in keys:
        if not isinstance(obj, dict):
            return None
        obj = obj.get(key)
    return number(obj)


def add(values):
    values = list(values)
    return sum(values) if values and all(v is not None for v in values) else None


def rounds(row, name):
    values = row.get(name)
    return values if isinstance(values, list) and values else []


def work(row, key=None):
    userland, pipeline = rounds(row, 'userland'), rounds(row, 'userlandPipeline')
    if not userland or not pipeline:
        return None
    values = userland + pipeline
    return add(field(v, 'compileCalls', key) if key else field(v, 'elapsedMs') for v in values)


def elapsed(row, name):
    return add(field(v, 'elapsedMs') for v in rounds(row, name))


def metrics(row):
    peak = field(row, 'resources', 'peakKiB')
    return {
        'userland': elapsed(row, 'userland'),
        'pipeline': elapsed(row, 'userlandPipeline'),
        'total': work(row),
        'cold_attempts': work(row, 'cold'),
        'cold_compiles': work(row, 'coldCompiles'),
        # run.mjs's `jit` counts actual linked/JIT compiler calls, separately
        # from the cold bridge's `coldCompiles`.
        'jit': work(row, 'jit'),
        # These are final VM counters, not deltas for the measured workloads.
        'cold_hits': field(row, 'execution', 'cold', 'hits'),
        'memo_hits': field(row, 'execution', 'coldMemo', 'hits'),
        'reloc': field(row, 'execution', 'cold', 'relocationHits'),
        'shadow_checks': field(row, 'execution', 'cold', 'relocationShadowChecks'),
        'shadow_failures': field(row, 'execution', 'cold', 'relocationShadowFailures'),
        'peak': peak / 1024 if peak is not None else None,
        'shell': field(row, 'promptMs'),
    }


def load(path):
    rows = []
    for line_no, line in enumerate(path.read_text().splitlines(), 1):
        if not line.strip():
            continue
        row = json.loads(line)
        if not isinstance(row, dict):
            raise ValueError(f'{path}:{line_no}: expected an object')
        if row.get('exit', 0) != 0 or row.get('closed', True) is False:
            raise ValueError(f'{path}:{line_no}: unsuccessful boot')
        for name in ('userland', 'userlandPipeline'):
            for result in rounds(row, name):
                if not isinstance(result, dict) or not result.get('correct', False) or result.get('exitStatus') != 0:
                    raise ValueError(f'{path}:{line_no}: unsuccessful {name} round')
        arm = row.get('arm', row.get('name'))
        if not isinstance(arm, str) or not arm:
            raise ValueError(f'{path}:{line_no}: missing arm')
        rows.append((arm, row))
    if len(rows) != 4 or len({arm for arm, _ in rows}) != 4:
        raise ValueError(f'{path}: expected four distinct arms (the driver must add `arm`)')
    return dict(rows)


def label(value):
    return str(value).replace('|', '\\|').replace('\n', ' ').replace('\r', ' ')


def fmt(value, digits=0):
    if value is None:
        return '—'
    return f'{value:,.{digits}f}'


def table(headers, rows):
    return '\n'.join(['| ' + ' | '.join(headers) + ' |',
                      '| ' + ' | '.join('---' for _ in headers) + ' |'] +
                     ['| ' + ' | '.join(map(str, row)) + ' |' for row in rows])


def render(groups, baseline):
    arms = list(groups[0])
    values = {arm: metrics(groups[0][arm]) for arm in arms}
    lines = ['## Matched Linux comparison', '', '### First four-arm round', '']
    lines.append(table(['Arm', 'Userland ms', 'Pipeline ms', 'Total ms', 'Peak MiB', 'Shell ms'],
                       [[label(a), *(fmt(values[a][k], 1) for k in ('userland', 'pipeline', 'total', 'peak', 'shell'))]
                        for a in arms]))
    lines += ['', '### Compiler and cache counters', '',
              'Attempts and compiles cover the measured userland and pipeline rounds. '
              'Hits and shadow counters cover the full VM run. A dash means the field was unavailable.', '']
    counter_keys = ('cold_attempts', 'cold_compiles', 'jit', 'cold_hits', 'memo_hits', 'reloc',
                    'shadow_checks', 'shadow_failures')
    lines.append(table(['Arm', 'Cold attempts', 'Cold compiles', 'JIT compiles', 'Cold staged', 'Memo hits',
                        'Reloc hits', 'Shadow checks', 'Shadow failures'],
                       [[label(a), *(fmt(values[a][k]) for k in counter_keys)] for a in arms]))
    pre_ra = {a: (groups[0][a].get('execution') or {}).get('preRA') for a in arms}
    pre_ra = {a: v if isinstance(v, dict) else {} for a, v in pre_ra.items()}
    pre_groups = []
    for title, pairs in [('Exports', [('exportHits', 'hits'), ('exportDeclines', 'declines')]),
                         ('Work', [('totalRARuns', 'RA runs'), ('totalFrontendDecodes', 'frontend decodes')]),
                         ('Reuse', [('reuseStores', 'stores'), ('reuseHits', 'hits'),
                                    ('reuseRejects', 'rejects'), ('reuseInvalidations', 'invalidations')])]:
        present = [(key, name) for key, name in pairs
                   if any(field(v, key) is not None for v in pre_ra.values())]
        if present:
            pre_groups.append((title, present))
    if pre_groups:
        lines += ['', '### PreRA counters', '',
                  'Full VM run. Values follow the order in each column heading.', '']
        headers = ['Arm'] + [title + ' (' + ' / '.join(name for _, name in pairs) + ')'
                             for title, pairs in pre_groups]
        lines.append(table(headers, [[label(a)] + [' / '.join(fmt(field(pre_ra[a], key)) for key, _ in pairs)
                                                    for _, pairs in pre_groups] for a in arms]))
    if len(groups) > 1:
        lines += ['', '### Paired rounds', '',
                  f'Baseline: **{label(baseline)}**. Ratios are medians of within-round arm / baseline '
                  'values; lower is better. Each input file is one same-runner round.', '']
        rows = []
        for key, title in [('userland', 'Userland'), ('pipeline', 'Pipeline'), ('total', 'Total'),
                           ('peak', 'Peak memory'), ('shell', 'Shell')]:
            for arm in arms:
                pairs = [(metrics(g[arm])[key], metrics(g[baseline])[key]) for g in groups]
                pairs = [(a, b) for a, b in pairs if a is not None and b is not None and b > 0]
                ratio = statistics.median(a / b for a, b in pairs) if pairs else None
                rows.append([title, label(arm), f'{ratio:.3f}×' if ratio is not None else '—',
                             f'{sum(a < b for a, b in pairs)}/{len(pairs)}'])
        lines.append(table(['Metric', 'Arm', 'Median ratio', 'Lower pairs'], rows))
    return '\n'.join(lines) + '\n'



def render_linked(groups):
    # Each row is a complete VM run. A missing counter in any round is
    # unavailable, not a zero or a median over a smaller sample.
    def median_field(arm, path, scale=1):
        samples = [field(g[arm], *path) for g in groups]
        return statistics.median(samples) / scale if all(v is not None for v in samples) else None

    linked = ('execution', 'linked')
    cold = ('execution', 'cold')
    tables = [
        ('Linked memo occupancy and hits', [
            ('Entries', linked + ('entries',), 1, 0),
            ('Payload MiB', linked + ('bytes',), 1024 * 1024, 3),
            ('Limit MiB', linked + ('maxPayloadBytes',), 1024 * 1024, 0),
            ('Hits incl. hints', linked + ('hits',), 1, 0),
            ('Misses', linked + ('misses',), 1, 0),
            ('Bypasses', linked + ('bypasses',), 1, 0),
            ('Two-page hits', linked + ('twoPageHits',), 1, 0),
            ('Two-page misses', linked + ('twoPageMisses',), 1, 0),
            ('Hint hits', linked + ('branchHintHits',), 1, 0),
            ('Hint misses', linked + ('branchHintMisses',), 1, 0),
        ]),
        ('Linked memo miss classifications', [
            ('Key absent', linked + ('jitMissKeyAbsent',), 1, 0),
            ('Input changed', linked + ('jitMissInputChanged',), 1, 0),
            ('Context changed', linked + ('jitMissContextChanged',), 1, 0),
            ('Second page changed', linked + ('jitMissTwoPageContentChanged',), 1, 0),
            ('Output capacity', linked + ('jitMissOutputCapacity',), 1, 0),
            ('Output unavailable', linked + ('jitMissOutputUnavailable',), 1, 0),
            ('Capacity evictions', linked + ('capacityEvictions',), 1, 0),
        ]),
        ('Compiler calls and recorded output', [
            ('Linked compiler calls incl. requests', ('execution', 'calls'), 1, 0),
            ('Cold compiler calls', cold + ('compileCalls',), 1, 0),
            ('Cold compiler throws', cold + ('compileThrows',), 1, 0),
            ('Cold emitted JIT bytes', cold + ('emittedBytesByKind', 'jit'), 1, 0),
            ('Cold emitted CIR bytes', cold + ('emittedBytesByKind', 'cir'), 1, 0),
            ('Staged CIR bytes', cold + ('stagedBytes',), 1, 0),
            ('Cold timed calls', cold + ('compileTiming', 'calls'), 1, 0),
            ('Cold compile ms (if timed)', cold + ('compileTiming', 'elapsedMs'), 1, 1),
        ]),
    ]
    lines = ['', '### Linked memo and compiler counters', '',
             'Each value is the median of four full-VM counters, not a measured-workload delta. '
             'Hits include hints; miss classes exclude status-5 requests and need not sum to all misses. '
             'A dash means at least one round lacked the field. '
             'Compile timing is present only when enabled; it covers cold compiler calls. '
             'These counters do not establish that a missing entry was reusable.', '']
    for title, columns in tables:
        lines += ['#### ' + title, '',
                  table(['Arm'] + [title for title, _, _, _ in columns],
                        [[label(arm)] + [fmt(median_field(arm, path, scale), digits)
                                         for _, path, scale, digits in columns]
                         for arm in groups[0]]), '']
    return '\n'.join(lines)


def check_rotation(groups):
    orders = [[row['arm'] for row in group] for group in groups]
    arms = set(orders[0])
    if any(set(order) != arms for order in orders):
        raise ValueError('groups do not contain the same four arms')
    # Each position must advance by the same four-arm cycle, as in codegen.py.
    step = dict(zip(orders[0], orders[1]))
    for pos in range(4):
        arm = orders[0][pos]
        seen = set()
        for group in range(4):
            if arm in seen or orders[group][pos] != arm:
                raise ValueError('boot positions do not follow a nonrepeating four-arm rotation')
            seen.add(arm)
            arm = step[arm]
        if arm != orders[0][pos] or seen != arms:
            raise ValueError('boot positions do not form a four-arm cycle')
    return orders



def main(root):
    groups = []
    for i in range(4):
        key = f'codegen{i}'
        path, = root.glob(f'*-{key}/results.jsonl')
        group = load(path)
        ORDERS[key] = 'hybrid hybrid hybrid hybrid'
        check(list(group.values()), key)
        groups.append(group)
    check_rotation([list(group.values()) for group in groups])
    for field_name in ('kernel', 'executables', 'node'):
        if len({json.dumps(r[field_name]) for g in groups for r in g.values()}) != 1:
            raise ValueError('Inconsistent ' + field_name)
    for arm in groups[0]:
        if len({(g[arm]['compiler'], g[arm]['sdk']) for g in groups}) != 1:
            raise ValueError('Compiler or SDK changed between rounds')
    if 'large' in groups[0]:
        assert len({(r['compiler'], r['sdk']) for g in groups for r in g.values()}) == 1
    print(render(groups, 'base'))
    if 'moved' in groups[0] or 'filtered' in groups[0]:
        early, cached = ('onepass','moved') if 'moved' in groups[0] else ('refresh','filtered')
        for g in groups:
            for candidate, ref in [(early, 'base'), (cached, 'session')]:
                assert g[candidate]['sdk'] == g[ref]['sdk']
                assert g[candidate]['compiler'] != g[ref]['compiler']
            assert g['session']['compiler'] == g['base']['compiler']
            if cached == 'filtered':
                assert g[early]['compiler'] == g[cached]['compiler']
        print(render(groups, 'session'))
    print(render_linked(groups))
    if all('launch' in row for group in groups for row in group.values()):
        print('### Repeated BusyBox exec (median ms by invocation)')
        print(table(['Arm','A','B','C','D'], [
            [label(arm), *(fmt(statistics.median(g[arm]['launch'][i]['elapsedMs'] for g in groups), 1)
                           for i in range(4))] for arm in groups[0]]))
    if 'shadow' in groups[0]:
        checks = sum(g['shadow']['execution']['cold']['relocationShadowChecks'] for g in groups)
        print(f'\nVerified {checks} shadow comparisons and four parent-to-child stages.')


if __name__ == '__main__':
    main(Path(sys.argv[1]))
