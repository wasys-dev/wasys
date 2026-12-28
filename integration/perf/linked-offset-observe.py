# SPDX-License-Identifier: MIT
"""Observe compiled cross-offset candidates. Never use these counts as proof."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys

SDK = '5830c57c10cbc2f921aba52599d84d1e0fdf59c4'


def run():
    build = json.loads(Path('development/build.json').read_text())
    assert Path('packed/sdk/unkernel.sha').read_text().strip() == SDK
    assert hashlib.sha256(Path('development/trialPC.wasm').read_bytes()).hexdigest() == build['codegen']['trialPC']['sha']
    raw = subprocess.check_output(
        ['timeout', '160', 'node', 'consumer/run.mjs', 'runtime', 'fixed', 'candidate'],
        env=dict(os.environ, PAIR_MODE='memo', PAIR_COMPILER='trialPC',
                 WAFEX_LINKED_PC='replay-offset-observe', WAFEX_LINKED_TIMING='0'), text=True)
    row = json.loads(raw)
    # Same correctness and actual-replay checks as the indexed-hints arm.
    check = runpy.run_path('integration/perf/linked-replay-paired.py')['check']
    check(row, 'indexed', build)
    o = row['execution']['pcOffsets']
    assert o['records'] > 0 and o['invalid'] == 0
    assert o['bytes'] <= o['maxBytes'] == 4 * 1024 * 1024
    assert o['entries'] <= o['maxEntries'] == 2048
    assert o['crossOffsetExactFullWindow'] <= o['crossOffsetFullWindow'] <= o['crossOffsetPrefix'] <= o['records']
    assert o['crossOffsetExactFullWindow'] <= o['crossOffsetExactOutput'] <= o['crossOffsetPrefix']
    assert o['crossOffsetExactPrefixOnly'] <= o['crossOffsetExactOutput']
    row['sdk'] = SDK
    with open('results.jsonl', 'x') as out:
        print(json.dumps(row, separators=(',', ':')), file=out)


def report():
    rows = [json.loads(line) for line in Path('results.jsonl').read_text().splitlines()]
    row, = rows
    assert row['sdk'] == SDK and row['closed'] and row['exit'] == 0
    o = row['execution']['pcOffsets']
    print('## Linked PC offset observation')
    print()
    print('Counts are independently compiled records with at least one retained witness. '
          'The bounded observer can miss witnesses. Equal output is evidence only, not authorization '
          'or a proof that bytes after the consumed prefix are irrelevant.')
    print()
    print('| Metric | Records |')
    print('|---|---:|')
    for label, key in [
        ('Compiled proven records', 'records'),
        ('Different offset, equal consumed prefix', 'crossOffsetPrefix'),
        ('Different offset, equal full input', 'crossOffsetFullWindow'),
        ('Different offset, equal output and metadata', 'crossOffsetExactOutput'),
        ('Equal output and full input', 'crossOffsetExactFullWindow'),
        ('Equal output, differing full input', 'crossOffsetExactPrefixOnly'),
        ('Different output or metadata', 'crossOffsetDifferentOutput'),
        ('Same PC conflicts', 'samePCConflicts'),
        ('Bucket drops', 'bucketDrops'), ('Evictions', 'evictions'),
        ('Retained entries', 'entries'), ('Retained payload bytes', 'bytes'),
    ]:
        print(f'| {label} | {o[key]} |')


if __name__ == '__main__':
    {'run': run, 'report': report}[sys.argv[1]]()
