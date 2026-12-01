#!/usr/bin/env python3
"""Apply the replay bar to judged runs: analyse.py SET A B [B...] [--cases C,C,...]

SET is a sample.json arm label (the cases drawn for it); A the reference arm; each B an arm read against A on the same
cases. The bar (AFK-10876's plan, Decided 3): a run fails only on a miss. B passes where its miss rate is at most 5
points above A's at three runs a case and at least 20 cases, and no case misses in more than one of B's three runs
where A missed in none. It is applied to the whole set and, for each role, to that role's cases, where the 20-case
floor is the whole set's. Only cases judged in both arms count."""
import json, os, statistics as st, sys
from lib import WORK, case_dir, load

args = [a for a in sys.argv[1:] if not a.startswith('--')]
only = next((a.split('=', 1)[1].split(',') for a in sys.argv[1:] if a.startswith('--cases=')), None)
SET, A, BS = args[0], args[1], args[2:]
cases = [c for c in load(f'{WORK}/sample.json')['cases'] if c['arm'] == SET and (not only or c['case'] in only)]
V = {'same': 'S', 'different_sound': 'D', 'miss': 'M'}


def runs(case, arm):
    out = []
    for r in '123':
        R = f'{case_dir(case)}/runs/{arm}-{r}'
        if os.path.exists(f'{R}/judge.json'):
            out.append((load(f'{R}/summary.json'), load(f'{R}/judge.json')))
    return out


def tally(cs, arm):
    rs = [x for c in cs for x in runs(c['case'], arm)]
    n = len(rs); m = sum(j['verdict']['verdict'] == 'miss' for _, j in rs)
    return {'runs': n, 'cases': len(cs), 'same': sum(j['verdict']['verdict'] == 'same' for _, j in rs),
            'diff': sum(j['verdict']['verdict'] == 'different_sound' for _, j in rs), 'miss': m,
            'miss_rate': 100 * m / n if n else None, 'blocked': sum(j['verdict']['blocked_by_world'] for _, j in rs),
            'cost_run': sum(s.get('metered_usd', s['cost_usd']) for s, _ in rs) / n if n else None, 'cost': sum(s.get('metered_usd', s['cost_usd']) for s, _ in rs),
            'judges': sum(j['cost_usd'] or 0 for _, j in rs),
            'ctx_act': st.median(s['context_at_act'] for s, _ in rs) if rs else None}


def bar(cs, b, floor):
    both = [c for c in cs if len(runs(c['case'], A)) == 3 and len(runs(c['case'], b)) == 3]
    ta, tb = tally(both, A), tally(both, b)
    repeat = [c['case'] for c in both if sum(j['verdict']['verdict'] == 'miss' for _, j in runs(c['case'], b)) > 1
              and not any(j['verdict']['verdict'] == 'miss' for _, j in runs(c['case'], A))]
    if floor and len(both) < 20: return 'cannot run', ta, tb, repeat, both
    ok = tb['runs'] and tb['miss_rate'] <= ta['miss_rate'] + 5 and not repeat
    return ('pass' if ok else 'fail'), ta, tb, repeat, both


def line(t): return (f"{t['runs']} runs over {t['cases']} cases: S {t['same']} D {t['diff']} M {t['miss']}, miss rate {t['miss_rate']:.1f}%, "
                     f"${t['cost_run']:.2f} a run (${t['cost']:.2f}, judges ${t['judges']:.2f}), "
                     f"median context at the act {t['ctx_act']:.0f}, shaped by withheld reads {t['blocked']}") if t['runs'] else 'no runs'


for b in BS:
    verdict, ta, tb, repeat, both = bar(cases, b, True)
    print(f'## {SET}: {b} against {A}, all roles: {verdict.upper()}')
    print(f'- {A}: {line(ta)}'); print(f'- {b}: {line(tb)}')
    print(f'- cases where {b} missed in more than one run and {A} in none: {repeat or "none"}')
    for role in sorted({c["role"] for c in cases}):
        v, ra, rb, rr, rboth = bar([c for c in cases if c['role'] == role], b, False)
        held = 'holds' if v == 'pass' else 'does not hold'
        print(f'### {role}: {held} ({len(rboth)} cases)')
        print(f'- {A}: {line(ra)}'); print(f'- {b}: {line(rb)}')
        if rr: print(f'- repeated misses where {A} had none: {rr}')
    print()
print('## Per case (verdicts run 1, 2, 3)')
for c in cases:
    row = []
    for arm in [A] + BS:
        rs = runs(c['case'], arm)
        if rs: row.append(f"{arm} {''.join(V[j['verdict']['verdict']] for _, j in rs)} ${sum(s.get('metered_usd', s['cost_usd']) for s, _ in rs):.2f}")
    print(c['case'], c['role'], c['title'][:48], ' | '.join(row))
if os.environ.get('WHYS'):
    for c in cases:
        for arm in [A] + BS:
            for s, j in runs(c['case'], arm):
                if j['verdict']['verdict'] == 'miss': print(c['case'], arm, s['run'], 'M', j['verdict']['why'])
