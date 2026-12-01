#!/usr/bin/env python3
"""Checks pick.py runs on a harvested case where its cell names one (`qualify`), each giving why the case is unusable,
or None, and writing what it read to the case's qualify.json.

risk   a question wake is risky where a landing since the last sweep, or one a `hub` delivery since then carried,
       changed a path the questions name (the whole path, or a file name of six characters or more), or where the
       questions cite a rule (2.47, rule 1.2.3) that one of the real session's writes before its answer names, as a
       sweep rewording that rule after a landing does. The last sweep's bound is the real session's own landings
       query's, else the start of the newest tech lead session before it on the product.
sweep  a wake whose first turn swept: a landings query naming its bound, at least one landing or `hub` delivery
       between that bound and the wake, and at least one sweep write in its first turn, which together are the label.
       A write is the sweep's where it names a ref that landed, closed or rode a `hub` delivery in the stretch, or a
       file name (six characters or more) a landing in it changed; the turn's other writes are its wake's own work, or
       a later stretch's, and the answer is never one. A write naming the wake's own subject (its title's ref) is the
       wake's, unless it also names the stretch. A stretch of more than MOST landings is a backlog no run sweeps."""
import json, os, re
from lib import dump, is_act, landing_paths, lit, load, rows

ANSWER = 'mcp__harness__answer_questions'
# The most landings a sweep case's stretch holds: a backlog past it outruns a run's 150 calls and 60 minutes.
MOST = 20
TS = re.compile(r"'(20\d\d-\d\d-\d\d[ T][0-9:.]+(?:Z|[+-]\d\d(?::?\d\d)?)?)'")


def _bound_of(h):
    """The bound the real session's own landings query names: the earliest time quoted in its first query of landings."""
    for x in h['order']:
        if not isinstance(x, str): continue
        u = h['uses'][x]
        if u['name'] != 'mcp__harness__query_history': continue
        sql = u['input'].get('sql', '')
        if re.search(r'\blandings\b', sql) and (m := TS.findall(sql)): return min(m)
    return None


def _product(h): return rows(f"SELECT attach_id FROM sessions WHERE id = {lit(h['session'])}")[0][0]


def _prev_wake(h, product):
    r = rows(f"""SELECT max(created_at) FROM sessions WHERE altitude = 'product' AND attach_id = {lit(product)} AND mode = 'tech_lead'
                 AND created_at < {lit(h['created_at'])}""")
    return r[0][0] if r else None


def _stretch(product, since, until):
    """The landings and `hub` deliveries between two times, and the landings each delivery carried: those landed after
    the delivery before it was made and before it was."""
    lands = rows(f"""SELECT ref, repo_name, landed_sha, ended_at, id FROM landings
                     WHERE product_id = {lit(product)} AND state = 'landed' AND landed_sha IS NOT NULL
                       AND ended_at > {lit(since)} AND ended_at <= {lit(until)} ORDER BY ended_at""")
    hub = rows(f"""SELECT * FROM (SELECT id, created_at, finished_at, lag(created_at) OVER (ORDER BY finished_at) FROM deliveries
                   WHERE product_id = {lit(product)} AND target = 'hub' AND state = 'delivered'
                     AND finished_at > timestamptz {lit(since)} - interval '3 days' AND finished_at <= {lit(until)}) x
                   WHERE finished_at > {lit(since)} ORDER BY finished_at""")
    carried = []
    for _, made, _, prev in hub:
        if prev: carried += rows(f"""SELECT ref, repo_name, landed_sha, ended_at, id FROM landings
                                     WHERE product_id = {lit(product)} AND state = 'landed' AND repo_name = 'afk'
                                       AND ended_at > {lit(prev)} AND ended_at <= {lit(made)}""")
    paths = landing_paths(sorted({r[4] for r in lands + carried}))
    shape = lambda r: {'ref': r[0], 'repo': r[1], 'sha': r[2], 'at': r[3], 'paths': paths[r[4]]}
    return [shape(r) for r in lands], [{'id': d[0], 'at': d[2]} for d in hub], [shape(r) for r in carried]


def _question_text(h, d):
    w = next((x for x in h['wakes'] if x['type'] == 'questions_routed'), None)
    src = load(f'{d}/wake-source.json') if os.path.exists(f'{d}/wake-source.json') else None
    if src: return json.dumps(src['input'].get('questions', []))
    return json.dumps(w['payload']) if w else ''


def risk(h, d):
    product = _product(h)
    since = _bound_of(h) or _prev_wake(h, product)
    if not since: return 'no sweep before it to bound the stretch'
    lands, hub, carried = _stretch(product, since, h['created_at'])
    text = _question_text(h, d)
    hits = []
    for l in lands + carried:
        names = [p for p in l['paths'] if p in text] + [os.path.basename(p) for p in l['paths']
                                                         if len(os.path.basename(p)) >= 6 and re.search(r'(?<![\w.-])' + re.escape(os.path.basename(p)) + r'(?![\w-])', text)]
        if names: hits.append({'ref': l['ref'], 'by': 'carried' if l in carried and l not in lands else 'landed', 'names': sorted(set(names))[:6]})
    rules = set(re.findall(r'(?:\brule\s+|\()(\d\.\d{1,2}(?:\.\d{1,2})?)\b', text))
    wrote = ' '.join(json.dumps(h['uses'][x]['input']) for x in _before_answer(h))
    for r in sorted(rules):
        if re.search(r'(?<![\d.])' + re.escape(r) + r'(?![\d])', wrote): hits.append({'rule': r, 'by': 'a write before its answer names it'})
    dump({'risky': bool(hits), 'since': since, 'until': h['created_at'], 'landings': len(lands), 'hub': len(hub), 'hits': hits}, f'{d}/qualify.json')
    return None


def _before_answer(h):
    """The real session's writes before its first answer: a sweep's, where it swept first."""
    writes = []
    for x in h['order']:
        if not isinstance(x, str): continue
        u = h['uses'][x]
        if u['name'] == ANSWER: break
        if is_act(u['name'], u['input']): writes.append(x)
    return writes


def sweep(h, d):
    since = _bound_of(h)
    if not since: return 'no landings query names its bound'
    product = _product(h)
    lands, hub, carried = _stretch(product, since, h['created_at'])
    if not lands and not hub: return 'no landing or hub delivery in its stretch'
    if len(lands) > MOST: return f'its stretch holds {len(lands)} landings, past the {MOST} a run can sweep within its caps'
    closed = [r[0] for r in rows(f"""SELECT ref FROM todos WHERE product_id = {lit(product)} AND state = 'closed'
                                     AND closed_at > {lit(since)} AND closed_at <= {lit(h['created_at'])}""")]
    refs = {l['ref'] for l in lands + carried if re.match(r'^[A-Z]+-\d+$', l['ref'])} | set(closed)
    files = {os.path.basename(p) for l in lands for p in l['paths'] if len(os.path.basename(p)) >= 6}
    # The wake's own subject (Questions from AFK-n) is its work, not the sweep's, unless a write also names the stretch.
    subject = set(re.findall(r'[A-Z]+-\d+', h['title'] or '')); stretch = refs - subject
    writes = []
    for x in h['order']:
        if not isinstance(x, str): continue
        u = h['uses'][x]
        if u['name'] == ANSWER or not is_act(u['name'], u['input']): continue
        t = json.dumps(u['input'])
        if any(re.search(re.escape(r) + r'(?!\d)', t) for r in subject) and not any(re.search(re.escape(r) + r'(?!\d)', t) for r in stretch): continue
        if any(re.search(re.escape(r) + r'(?!\d)', t) for r in refs) or any(re.search(r'(?<![\w.-])' + re.escape(f) + r'(?![\w-])', t) for f in files):
            writes.append(x)
    if not writes: return 'no write in its first turn names what its stretch landed, closed or delivered'
    dump({'since': since, 'until': h['created_at'], 'writes': writes, 'landings': len(lands), 'hub': len(hub), 'closed': len(closed)}, f'{d}/qualify.json')
    return None
