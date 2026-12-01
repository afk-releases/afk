#!/usr/bin/env python3
"""The replay's running spend: spend.py -> each arm's runs and judges, and the total, smoke runs (run 0) apart."""
import glob, json, os
from collections import defaultdict
from lib import WORK

t = defaultdict(lambda: [0, 0.0, 0.0])
for f in glob.glob(f'{WORK}/cases/*/runs/*/summary.json'):
    s = json.load(open(f)); k = ('smoke ' if s['run'] == '0' else '') + s['arm']
    t[k][0] += 1; t[k][1] += s.get('metered_usd', s['cost_usd'])
    j = os.path.join(os.path.dirname(f), 'judge.json')
    if os.path.exists(j): t[k][2] += json.load(open(j)).get('cost_usd') or 0
for k, (n, c, j) in sorted(t.items()): print(f'{k}: {n} runs ${c:.2f}, judges ${j:.2f}')
print(f"total ${sum(c + j for _, c, j in t.values()):.2f}")
