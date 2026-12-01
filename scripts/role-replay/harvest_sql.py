"""The reads harvest.py makes: the main thread's content blocks a page at a time, and one value read in chunks."""
from lib import rows

CH = 6000

# Each content block of the main thread's assistant and user rows before the first result, after (seq, i): a call's
# name and input (each column named, since a read keys its columns by name), a text, a tool result's id and size, and a string a user row holds, with each message's usage.
BLOCKS = """
WITH e AS (SELECT seq, payload FROM session_events WHERE session_id = {sid} AND type = 'sdk' AND seq < {end} AND seq >= {seq}
             AND payload->>'type' IN ('assistant', 'user') AND payload->>'parent_tool_use_id' IS NULL)
SELECT * FROM (
  SELECT e.seq, e.payload->>'type' typ, b.i::int i, b.c->>'type' kind, b.c->>'id' bid, b.c->>'name' nam,
         left((b.c->'input')::text, 12000) inp, coalesce(length((b.c->'input')::text), 0) inp_n, left(b.c->>'text', 3000) txt,
         b.c->>'tool_use_id' use_id, e.payload->'message'->>'id' mid, (e.payload->'message'->'usage')::text usg,
         coalesce(length((b.c->'content')::text), 0) res_n
  FROM e, json_array_elements(CASE WHEN json_typeof(e.payload->'message'->'content') = 'array' THEN e.payload->'message'->'content' ELSE '[]' END)
       WITH ORDINALITY b(c, i)
  WHERE b.c->>'type' IN ('tool_use', 'text', 'tool_result')
  UNION ALL
  SELECT e.seq, e.payload->>'type', 0, 'string', NULL, NULL, NULL, 0, left(e.payload->'message'->>'content', 3000), NULL, NULL, NULL, 0
  FROM e WHERE json_typeof(e.payload->'message'->'content') = 'string'
) x WHERE (seq, i) > ({seq}, {i}) ORDER BY 1, 3 LIMIT 200"""


def chunked(expr, where, n, source='', cond='true'):
    """One value of one event, read 30 chunks a call: each chunk is a row of its own, under the read's 16K cut."""
    frm = f'session_events e{", " + source if source else ""}'
    parts, o = {}, 1
    while o <= max(n, 1):
        got = rows(f'SELECT g.o, substr({expr}, g.o, {CH}) FROM {frm}, generate_series({o}, {max(n, 1)}, {CH}) g(o) '
                   f'WHERE e.{where} AND {cond} ORDER BY g.o LIMIT 30')
        if not got: break
        parts.update({a: b for a, b in got}); o = max(parts) + CH
    return ''.join(parts[k] or '' for k in sorted(parts))


def batched(items, fetch, cap=200_000, most=40):
    """Small values read many a call: items are (key, size); fetch(keys) gives {key: text}. Each is under the 16K cut."""
    out, batch, size = {}, [], 0
    for k, n in items:
        if batch and (size + n > cap or len(batch) >= most): out.update(fetch(batch)); batch, size = [], 0
        batch.append(k); size += n
    if batch: out.update(fetch(batch))
    return out


def contents(items, most=35):
    """Tool results' contents, any size: items are (seq, i, size). Each is cut into CH-sized pieces, and the pieces of
    many results are read 35 a call, each a row under the read's 16K cut."""
    want = [(s, i, o) for s, i, n in items for o in range(1, max(n, 1) + 1, CH)]
    got = {}
    for k in range(0, len(want), most):
        part = want[k:k + most]
        vals = ','.join(f'({s},{i},{o})' for s, i, o in part)
        for s, i, o, t in rows(f"SELECT w.s, w.i, w.o, substr((b.c->'content')::text, w.o, {CH}) FROM (VALUES {vals}) w(s, i, o) "
                               f"JOIN session_events e ON e.seq = w.s, json_array_elements(e.payload->'message'->'content') WITH ORDINALITY b(c, i) "
                               f"WHERE b.i = w.i"):
            got.setdefault((s, i), {})[o] = t or ''
    return {k: ''.join(v[o] for o in sorted(v)) for k, v in got.items()}
