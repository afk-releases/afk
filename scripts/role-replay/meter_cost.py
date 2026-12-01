#!/usr/bin/env python3
"""Price runs from the gateway's own meter: meter_cost.py [--all] -> each run's summary.json gains metered_usd.

Each model call of a run (its model, uncached input and cache reads) is matched to the meter's row for this session
(model_meter) in the run's time window, and the run costs what the meter priced those rows at. A call with no row
keeps the driver's price. A run stopped by a driver before AFK-10944's fix sent one more request after its act and
was cut mid-stream. The meter books that request as a worst-case estimate, so it is carried here at a bound taken
from its own run: the metered cost of the run's last call before it, which carried that context with an output that
ran to its end. The summary marks it (cut_estimate_usd)."""
import glob, json, os, sys
from lib import WORK, lit, rows

SID = os.environ['AFK_SESSION_ID']
for f in sorted(glob.glob(f'{WORK}/cases/*/runs/*/summary.json')):
    s = json.load(open(f))
    if 'metered_usd' in s and '--all' not in sys.argv: continue
    R = os.path.dirname(f)
    calls = {}
    for l in open(f'{R}/run.jsonl'):
        try: e = json.loads(l)
        except ValueError: continue
        if e.get('type') == 'assistant':
            m = e['message']; u = m.get('usage') or {}
            calls.setdefault(m['id'], (m.get('model') or s['model'], u.get('input_tokens', 0), u.get('cache_read_input_tokens', 0)))
    if not calls: continue
    t0 = os.path.getmtime(f'{R}/mcp.json'); t1 = os.path.getmtime(f)
    reads = sorted({c[2] for c in calls.values()})
    got = rows(f"""SELECT model, input_tokens, cache_read_tokens, cost_usd FROM model_meter WHERE session_id = {lit(SID)}
                   AND at BETWEEN to_timestamp({t0 - 60}) AND to_timestamp({t1 + 60}) AND NOT estimated
                   AND cache_read_tokens IN ({','.join(map(str, reads))})""")
    pool = {}
    for md, i, r, c in got: pool.setdefault((md, i, r), []).append(float(c))
    usd, matched, last = 0.0, 0, 0.0
    for md, i, r in calls.values():
        hit = pool.get((md, i, r))
        if hit: last = hit.pop(0); usd += last; matched += 1
    unmatched = len(calls) - matched
    if unmatched: usd += s['cost_usd'] * unmatched / len(calls)
    cut = 0.0
    if s['end'] == 'act' and not s.get('clean_stop'): cut = last
    s.update(metered_usd=round(usd + cut, 4), metered_calls=matched, unmatched_calls=unmatched, cut_estimate_usd=round(cut, 4))
    with open(f, 'w') as o: json.dump(s, o, indent=1)
    print(s['case'], s['arm'], s['run'], 'driver', s['cost_usd'], 'metered', s['metered_usd'], 'matched', matched, '/', len(calls), flush=True)
