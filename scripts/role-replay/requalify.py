#!/usr/bin/env python3
"""Read each picked case again with its cell's qualify function, where that function changed after the pick:
requalify.py [CASE...] -> each case's qualify.json, and sample.json's `risky` flags. A case it finds unusable is said,
never dropped: the record says what became of it."""
import sys
import qualify
from lib import WORK, case_dir, dump, load

S = load(f'{WORK}/sample.json'); D = load(f'{WORK}/draws.json')
for c in S['cases']:
    check = D['draws'][c['cell']].get('qualify')
    if not check or (sys.argv[1:] and c['case'] not in sys.argv[1:]): continue
    d = case_dir(c['case'])
    why = getattr(qualify, check)(load(f'{d}/harvest.json'), d)
    q = load(f'{d}/qualify.json') if not why else {}
    if 'risky' in c: c['risky'] = bool(q.get('risky'))
    print(c['case'], check, why or '', q.get('risky', ''), q.get('hits', '')[:3] if q.get('hits') else '', flush=True)
dump(S, f'{WORK}/sample.json')
