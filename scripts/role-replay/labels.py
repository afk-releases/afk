#!/usr/bin/env python3
"""The record's case table: labels.py [SET] -> markdown on stdout. Each case's label is the real session's first act
outside itself (or the end of its turn), named by its tool and what it acted on, and the number of calls before it. A
case labelled by its answer gives the answer; a sweep case gives its stretch and each write of the real sweep's, its
documents by title."""
import json, os, sys
from collections import Counter
from lib import WORK, case_dir, load

TITLES = {r[0]: r[2] for r in load(f'{WORK}/docmeta.json')} if os.path.exists(f'{WORK}/docmeta.json') else {}


def what(tool, inp):
    t = tool.replace('mcp__harness__', '')
    if inp is None: return 'ended its turn without an act'
    if t == 'answer_questions': return f"answer_questions on {inp.get('todo') or inp.get('ref') or ''}: " + '; '.join(
        (a.get('answer') or a.get('other') or a.get('label') or ' / '.join(a.get('labels') or []) or ('forward' if a.get('forward') else ''))[:90] for a in (inp.get('answers') or [])[:3])
    if t in ('edit_doc', 'update_doc'):
        i = inp.get('doc_id', ''); title = next((v for k, v in TITLES.items() if k.startswith(i)), None) if i else None
        return f"{t} on *{title}*" if title else f"{t} on doc {i[:8]}"
    if t in ('edit_todo', 'update_todo', 'close_todo'): return f"{t} on {inp.get('todo_id') or inp.get('ref') or ''}"
    if t == 'add_todo': return f"add_todo: {(inp.get('title') or '')[:80]}"
    if t == 'SendMessage': return f"SendMessage to {inp.get('to', '')}"
    if t == 'order_upkeep': return f"order_upkeep, {len(inp.get('order') or [])} ordered"
    if t == 'recommend_guardrail': return f"recommend_guardrail: {inp.get('verdict')}"
    if t == 'deliver': return 'deliver a delivery card'
    if t in ('file_trust', 'create_doc'): return f"{t}: {(inp.get('title') or '')[:80]}"
    if t == 'check_incident': return f"check_incident on {inp.get('ref')}, live {inp.get('live')}"
    if t == 'research': return 'research: a question to the research worker'
    if t == 'Bash': return 'Bash: a POST to afk\'s API' if 'POST' in inp.get('command', '') else 'Bash: ' + inp.get('command', '')[:60]
    return f"{t} {json.dumps(inp)[:90]}"


def sweep_label(before):
    """A sweep's writes, each document's edits counted under its title."""
    n = Counter(what(b['tool'], b['input']) if b['tool'].endswith(('edit_doc', 'update_doc')) else None for b in before)
    parts = [f"{k} ×{v}" if v > 1 else k for k, v in n.items() if k]
    parts += [what(b['tool'], b['input']) for b in before if not b['tool'].endswith(('edit_doc', 'update_doc'))]
    return '; '.join(parts)


only = sys.argv[1] if len(sys.argv) > 1 else None
cases = [c for c in load(f'{WORK}/sample.json')['cases'] if not only or c['arm'] == only]
sweep = any(c.get('label') == 'sweep' for c in cases)
if sweep:
    print('| # | Session | Wake it swept in | Stretch (UTC) | Landings, `hub` deliveries, closings | The label: the real sweep\'s writes |')
    print('|---|---|---|---|---|---|')
else:
    print('| # | Session | Role | Wake | Calls before the act | The label: the real act |')
    print('|---|---|---|---|---|---|')
for c in cases:
    d = case_dir(c['case']); a = load(f'{d}/real.json')['act']
    if c.get('label') == 'sweep':
        q = load(f'{d}/qualify.json')
        print(f"| {c['case']} | {c['session'][:8]} | {c['title']} | {q['since'][:16]} to {q['until'][:16]} | {q['landings']}, {q['hub']}, {q.get('closed', '')} | "
              f"{sweep_label(a.get('before') or []).replace('|', '/')} |")
    else:
        risky = ' (risky)' if c.get('risky') else ''
        print(f"| {c['case']} | {c['session'][:8]} | {c['role'].replace('_', ' ')} | {c['title']}{risky} | {a['calls_before']} | {what(a['tool'], a['input']).replace('|', '/')} |")
