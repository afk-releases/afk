#!/usr/bin/env python3
"""Walk each cell of draws.json in draw order, harvesting each session, until the cell holds its n usable cases:
pick.py -> $RR_WORK/sample.json and $RR_WORK/cases/<case>/{harvest.json, wake-source.json}

A case is usable where its first wake can be given again (words afk kept, or a routed question or a message
the sender's own call holds in full), no other wake reached the session before its first act, and its first turn
did not end on a usage limit. An unusable draw is recorded with its reason and replaced by the next one.

A cell's `label` says which act is the case's label: its first act outside itself (`first`, the default), its first
`answer_questions` (`answer`), which the earlier acts of a sweep may precede, or the writes its qualify function picks
out (`sweep`), where the replay gives a wake of its own and the case's first wake need not be given again. A cell's `qualify` names a function of
qualify.py that reads a harvested case and gives why it is unusable, or None, and may write what it read beside it;
where it marks a case risky (qualify.json's `risky`), the cell's `risky_min` keeps that many of its n for risky cases."""
import json, os, re, shutil
import qualify
from harvest import harvest
from lib import WORK, case_dir, dump, is_act, lit, load, rows

FIRST = ('user_input', 'questions_routed', 'peer_message_revived')
LATER = ('user_input', 'questions_routed', 'peer_message_revived', 'peer_message_relayed', 'origin_answered', 'ops_wake')


ANSWER = 'mcp__harness__answer_questions'


def first_act_seq(h, label='first'):
    for x in h['order']:
        if not isinstance(x, str): continue
        u = h['uses'][x]
        if u['name'] == ANSWER if label == 'answer' else is_act(u['name'], u['input']): return u['seq']
    return None


def sender_call(w, at):
    """The sender's own SendMessage or ask_questions call behind an event that kept only part of its words."""
    p = w['payload']
    if w['type'] == 'peer_message_revived': ref, tool, probe = p['from'].split('/')[-1], 'SendMessage', p['text'][:60]
    else: ref, tool, probe = p['todo'], 'mcp__harness__ask_questions', p['questions'][0][:60]
    probe = re.split(r'["\\\n]', probe)[0]
    r = rows(f"""SELECT e.session_id, c->'input' FROM session_events e, json_array_elements(e.payload->'message'->'content') c
      WHERE e.session_id IN (SELECT s.id FROM sessions s LEFT JOIN todos t ON s.attach_id = t.id AND s.altitude = 'todo'
                             WHERE t.ref = {lit(ref)} OR s.ref = {lit(ref)})
        AND e.type = 'sdk' AND e.payload->>'type' = 'assistant'
        AND e.created_at BETWEEN timestamptz {lit(at)} - interval '30 minutes' AND timestamptz {lit(at)} + interval '1 minute'
        AND c->>'type' = 'tool_use' AND c->>'name' = {lit(tool)} AND position({lit(probe)} in (c->'input')::text) > 0
      ORDER BY e.seq DESC LIMIT 1""")
    if not r: return None
    sender = rows(f"SELECT s.mode, s.title, s.altitude, t.title todo_title FROM sessions s LEFT JOIN todos t ON s.attach_id = t.id AND s.altitude = 'todo' WHERE s.id = {lit(r[0][0])}")[0]
    return {'type': w['type'], 'event': p, 'at': at, 'ref': ref, 'sender_session': r[0][0], 'sender_mode': sender[0],
            'sender_title': sender[1], 'sender_altitude': sender[2], 'todo_title': sender[3], 'input': r[0][1]}


def precheck(sid, label='first'):
    if label == 'sweep': return None
    """The same wake test as usable(), from the events alone, so a draw that fails it costs one read, not a harvest.
    Its act is any write-shaped call (a harness tool that is not a read, a file write or a message), or for an `answer`
    label the first answer_questions."""
    acted = ("c->>'name' = 'mcp__harness__answer_questions'" if label == 'answer' else
             """(c->>'name' IN ('Edit', 'Write', 'NotebookEdit', 'SendMessage')
                  OR (c->>'name' LIKE 'mcp\\_\\_harness\\_\\_%' AND split_part(c->>'name', '__', 3) !~ '^(read_|list_|search_|get_)'
                      AND split_part(c->>'name', '__', 3) NOT IN ('query_history', 'run_output', 'doc_history', 'staging_reads', 'check_views', 'staging_cluster')))""")
    r = rows(f"""WITH e AS (SELECT seq, type, payload FROM session_events WHERE session_id = {lit(sid)}),
      fin AS (SELECT coalesce(min(seq), 1e15) s FROM e WHERE type = 'sdk' AND payload->>'type' = 'result'),
      act AS (SELECT min(e.seq) s FROM e, json_array_elements(e.payload->'message'->'content') c, fin
              WHERE e.type = 'sdk' AND e.payload->>'type' = 'assistant' AND e.payload->>'parent_tool_use_id' IS NULL AND e.seq < fin.s
                AND c->>'type' = 'tool_use' AND {acted})
      SELECT e.seq, e.type, (SELECT s FROM act) FROM e, fin WHERE e.seq < fin.s AND e.type IN ({','.join(lit(w) for w in LATER)}) ORDER BY e.seq""")
    first = next((x for x in r if x[1] in FIRST), None)
    if not first: return 'no wake afk kept or a template rebuilds'
    if label == 'answer' and first[2] is None: return 'no answer_questions in its first turn'
    later = [x[1] for x in r if x[0] > first[0] and (x[2] is None or x[0] < x[2])]
    return f'another wake ({later[0]}) reached it before its first act' if later else None


def usable(h, d, label='first'):
    if label == 'sweep':
        if h['result'] and 'limit' in (h['result'].get('result') or '').lower() and h['result'].get('is_error'): return 'its first turn ended on a usage limit'
        return None if h['uses'] else 'no calls in its first turn'
    first = next((w for w in h['wakes'] if w['type'] in FIRST), None)
    if not first: return 'no wake afk kept or a template rebuilds'
    act = first_act_seq(h, label)
    if label == 'answer' and act is None: return 'no answer_questions in its first turn' 
    later = [w['type'] for w in h['wakes'] if w['seq'] > first['seq'] and w['type'] in LATER and (act is None or w['seq'] < act)]
    if later: return f'another wake ({later[0]}) reached it before its first act'
    if h['result'] and 'limit' in (h['result'].get('result') or '').lower() and h['result'].get('is_error'): return 'its first turn ended on a usage limit'
    if not h['uses']: return 'no calls in its first turn'
    if first['type'] != 'user_input':
        at = rows(f"SELECT created_at FROM session_events WHERE seq={first['seq']}")[0][0]
        src = sender_call(first, at)
        if not src: return "the sender's own call was not found"
        dump(src, os.path.join(d, 'wake-source.json'))
    return None



def main():
    D = load(f'{WORK}/draws.json')
    prev = load(f'{WORK}/sample.json') if os.path.exists(f'{WORK}/sample.json') else {'cases': [], 'skipped': []}
    cases, skipped, replaced = prev['cases'], prev['skipped'], prev.get('replaced', [])
    seen = {c['session'] for c in cases + replaced} | {s['session'] for s in skipped}
    for ci, cell in enumerate(D['draws']):
        have = [c for c in cases if c['cell'] == ci]
        prefix = cell['arm'][0].upper()
        label, check, risky_min = cell.get('label', 'first'), cell.get('qualify'), cell.get('risky_min', 0)
        for cand in cell['order']:
            if len(have) >= cell['n']: break
            # The slots left that the risky minimum still needs take only risky cases.
            need = risky_min - sum(1 for c in have if c.get('risky'))
            only_risky = need > 0 and cell['n'] - len(have) <= need
            if cand['session'] in seen: continue
            seen.add(cand['session'])
            # The next number no case has had, a replaced one's included.
            n = next(f'{prefix}{k:02d}' for k in range(1, 1000) if not os.path.exists(case_dir(f'{prefix}{k:02d}')))
            d = case_dir(n)
            why = precheck(cand['session'], label)
            if why:
                skipped.append({'cell': ci, 'session': cand['session'], 'title': cand['title'], 'why': why})
                print('skip', cand['session'][:8], cand['title'][:50], '-', why, flush=True)
                continue
            h = harvest(cand['session'], d)
            why = usable(h, d, label) or (getattr(qualify, check)(h, d) if check else None)
            risky = os.path.exists(f'{d}/qualify.json') and load(f'{d}/qualify.json').get('risky', False)
            if not why and only_risky and not risky: why = 'the slots left are for risky cases, and this one is not'
            if why:
                skipped.append({'cell': ci, 'session': cand['session'], 'title': cand['title'], 'why': why}); shutil.rmtree(d)
                print('skip', cand['session'][:8], cand['title'][:50], '-', why, flush=True)
                continue
            c = {'case': n, 'cell': ci, 'arm': cell['arm'], 'role': cell['role'], 'kind': cell['kind'], 'session': cand['session'],
                 'title': cand['title'], 'at': cand['at'], 'usd': cand['usd'], 'label': label, **({'risky': risky} if check else {})}
            cases.append(c); have.append(c)
            print('case', n, cell['role'], cand['title'][:60], flush=True)
            dump({'cases': cases, 'skipped': skipped, 'replaced': replaced}, f'{WORK}/sample.json')
        if len(have) < cell['n']: print('SHORT', cell['role'], cell['kind'], len(have), 'of', cell['n'])
    dump({'cases': cases, 'skipped': skipped, 'replaced': replaced}, f'{WORK}/sample.json')


if __name__ == '__main__': main()
