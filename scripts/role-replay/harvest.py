#!/usr/bin/env python3
"""Harvest one session's first turn: harvest.py SESSION_ID OUTDIR -> OUTDIR/harvest.json
Its wake events, its main-thread calls, texts and usage, and the results of its harness reads, read out of
session_events in SQL through this session's own query_history, one call at a time. Only what a replay serves or
judges is read: a first turn can hold many megabytes of thinking and file reads that neither needs."""
import json, os, sys
from harvest_sql import BLOCKS, CH, batched, chunked, contents
from lib import dump, harness_read, lit, rows

WAKES = ('user_input', 'ops_wake', 'questions_routed', 'peer_message_revived', 'route_woken', 'origin_answered',
         'delivery_lead_wake', 'peer_message_saved', 'peer_message_relayed', 'turn_woken', 'work_review')
# Served from the documents at their version (docs.json), so the real session's results for them are not read.
SERVED = ('read_doc', 'search_docs')
# Shell reads are kept, cut, as what a session printed of a read too large to keep (build_cases.py serves them so).
SHELL, SHELL_CAP = ('Bash', 'Read'), 20000
OVERSIZE, PERSISTED = 'exceeds maximum allowed tokens', '<persisted-output>'


def text_of(raw):
    """A tool result's content as text, where its JSON may have been cut short."""
    for t in (raw, raw + '"', raw + '"}]'):
        try: v = json.loads(t); break
        except ValueError: v = None
    if v is None: return raw
    if isinstance(v, list): return '\n'.join(x.get('text', '') for x in v if isinstance(x, dict))
    return v if isinstance(v, str) else json.dumps(v)


def harvest(sid, out):
    os.makedirs(out, mode=0o700, exist_ok=True)
    meta = rows(f'SELECT mode, ref, created_at, title, cli_session_id FROM sessions WHERE id={lit(sid)}')[0]
    end = rows(f"SELECT min(seq) FROM session_events WHERE session_id={lit(sid)} AND type='sdk' AND payload->>'type'='result'")[0][0] or 10 ** 15
    wake_rows = rows(f"SELECT seq, type, length(payload::text) FROM session_events WHERE session_id={lit(sid)} "
                     f"AND type IN ({','.join(lit(w) for w in WAKES)}) AND seq < {end} ORDER BY seq")
    small = batched([(s, n) for s, _, n in wake_rows if n <= CH],
                    lambda b: dict(rows(f"SELECT seq, payload::text FROM session_events WHERE seq IN ({','.join(map(str, b))})")))
    wakes = [{'type': t, 'seq': s, 'payload': json.loads(small[s] if s in small else chunked('payload::text', f'seq={s}', n))} for s, t, n in wake_rows]
    blocks, after = [], (0, 0)
    while True:
        r = rows(BLOCKS.format(sid=lit(sid), end=end, seq=after[0], i=after[1]))
        blocks += r
        if len(r) < 200: break
        after = (r[-1][0], r[-1][2])
    uses, results, order, usage, wanted, shell = {}, {}, [], {}, [], []
    for seq, typ, i, kind, bid, name, inp, inp_n, text, use_id, mid, use, res_n in blocks:
        if typ == 'assistant' and mid and use: usage[mid] = json.loads(use)
        if kind == 'tool_use':
            if inp_n > 12000: inp = chunked("(c->'input')::text", f'seq={seq}', inp_n, "json_array_elements(payload->'message'->'content') WITH ORDINALITY b(c, i)", f'b.i={i}')
            uses[bid] = {'name': name, 'input': json.loads(inp or '{}'), 'seq': seq}; order.append(bid)
        elif kind == 'text' and typ == 'assistant': order.append({'text': text, 'seq': seq})
        elif kind == 'string': order.append({'user': text, 'seq': seq})
        elif kind == 'tool_result':
            u = uses.get(use_id)
            if u and u['name'].startswith('mcp__harness__') and harness_read(t := u['name'].split('__', 2)[2]) and t not in SERVED:
                wanted.append((seq, i, use_id, res_n))
            elif u and u['name'] in SHELL:
                shell.append((seq, i, use_id, min(res_n, SHELL_CAP)))
    got = contents([(s, i, n) for s, i, _, n in wanted])
    for s, i, use_id, _ in wanted: results[use_id] = json.loads(got[(s, i)])
    big = [uses[u]['seq'] for u, r in results.items() if OVERSIZE in json.dumps(r)[:600] or PERSISTED in json.dumps(r)[:600]]
    shell = [x for x in shell if big and x[0] > min(big)]
    got = contents([(s, i, n) for s, i, _, n in shell])
    shells = {use_id: text_of(got.get((s, i), '')) for s, i, use_id, _ in shell}
    # A result past the read's 16K cut (a long last text) is read in chunks.
    n_res = rows(f'SELECT length(payload::text) FROM session_events WHERE seq={end}')[0][0] if end < 10 ** 15 else 0
    res = [[chunked('payload::text', f'seq={end}', n_res) if n_res > CH else rows(f'SELECT payload::text FROM session_events WHERE seq={end}')[0][0]]] if n_res else []
    h = {'session': sid, 'mode': meta[0], 'ref': meta[1], 'created_at': meta[2], 'title': meta[3], 'cli': meta[4], 'wakes': wakes,
         'uses': uses, 'order': order, 'results': results, 'shell': shells, 'usage': [{'id': k, 'usage': v} for k, v in usage.items()],
         'result': json.loads(res[0][0]) if res else None}
    dump(h, os.path.join(out, 'harvest.json'))
    return h


if __name__ == '__main__':
    h = harvest(sys.argv[1], sys.argv[2])
    print(sys.argv[1][:8], h['mode'], h['ref'], 'uses', len(h['uses']), 'results', len(h['results']), 'wakes', [w['type'] for w in h['wakes']])
