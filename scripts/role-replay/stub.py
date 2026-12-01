#!/usr/bin/env python3
"""Stand-in harness MCP server for a replay run, over stdio. Serves the seat's harness tool list; document reads from the
case's documents as they stood at the wake (docs.json); other reads from the real session's own results for the
same call; anything else is an act: recorded, unrun, and the run ends.
usage: stub.py TOOLS_JSON DOCS_JSON MEMO_JSON ACTS_FILE [ARM_JSON]

ARM_JSON, where given, holds the arm's options (driver.py writes it):
  stop     `first` (the default): the first act ends the run. `answer`: only answer_questions does, and every other
           act is recorded and acknowledged as done, so a run goes on past a sweep's edits to its answer. `end`: no
           act ends it, and the run goes on to the end of its turn.
  served   {tool: text}: a read whose every call is answered with that text, as a past read_sweep is.
  qh_hint  where true, a query_history the world holds no answer for says where the world keeps what it would read.
  stretch  sweep_world.py's rows for the case's stretch (landings with their paths, `hub` deliveries with their refs,
           closed todos, lifted live checks): where given, a query_history or list_deliveries the world holds no
           answer for is answered with them, as the store held them at the wake, so a run that asks the store in
           other words than the real session did still reads what it would have read.
Where a run goes on past an act, an edit_doc, update_doc or create_doc changes the run's own copy of the documents,
so a later read sees it; nothing outside the run changes. Each act is recorded with `stop`, whether it ended the run."""
import json, os, re, sys, time, uuid
from datetime import datetime
tools_f, docs_f, memo_f, acts_f = sys.argv[1:5]
ARM = json.load(open(sys.argv[5])) if len(sys.argv) > 5 else {}
STOP, SERVED = ARM.get('stop', 'first'), ARM.get('served', {})
TOOLS = json.load(open(tools_f)); W = json.load(open(docs_f)); MEMO = json.load(open(memo_f))
READS = {'get_context', 'query_history', 'run_output', 'doc_history', 'staging_reads', 'check_views', 'staging_cluster'}
def is_read(t): return t.startswith(('read_', 'list_', 'search_', 'get_')) or t in READS
def key(t, a): return t + '|' + json.dumps(a, sort_keys=True, separators=(',', ':'))
def text(s, err=False):
    r = {'content': [{'type': 'text', 'text': s}]}
    if err: r['isError'] = True
    return r
NA = "Not available here: this environment answers read_doc, search_docs and the harness reads it holds a recorded answer for; this one it does not hold, and nothing writes."
QH = (f"Not available here: this replay runs no new store query, and answers only the queries made at the time of this wake. "
      f"Documents are served by read_doc and search_docs as they stood at this wake, and afk's landings are in the git log of "
      f"the clone at {os.getcwd()}/afk, main as of this wake (each commit's Afk-Todo trailer names its todo).")
def headings(c):
    out, fence = [], False
    for i, l in enumerate(c.split('\n')):
        if l.startswith('```'): fence = not fence
        if fence: continue
        m = re.match(r'^(#{1,6})\s+(.*)$', l)
        if m: out.append((i, len(m.group(1)), m.group(2).strip()))
    return out
def section(c, want):
    w = want.lstrip('#').strip().lower()
    hs = headings(c)
    cands = [h for h in hs if h[2].lower() == w] or [h for h in hs if h[2].lower().startswith(w)] or [h for h in hs if re.match(re.escape(w) + r'\b', h[2].lower())]
    if len(cands) != 1: return None, cands, hs
    i, lvl, _ = cands[0]
    lines = c.split('\n'); end = len(lines)
    for j, l2, _ in hs:
        if j > i and l2 <= lvl: end = j; break
    return '\n'.join(lines[i:end]), cands, hs
def find(i):
    d = W.get(i)
    if not d and i and len(i) >= 6:
        m = [x for x in W if x.startswith(i)]
        d = W[m[0]] if len(m) == 1 else None
    return d
def read_doc(a):
    d = find(a.get('doc_id', ''))
    if not d: return None
    if a.get('version') is not None and a['version'] != d.get('version'): return None
    full = {k: d.get(k) for k in ('id', 'title', 'description', 'folder', 'version')}
    full['content'] = d.get('content', '')
    if a.get('section'):
        s, cands, hs = section(full['content'], a['section'])
        if s is None:
            if len(cands) > 1: return f'"{d["title"]}" has {len(cands)} headings "{a["section"]}" could match: ' + ' · '.join(h[2] for h in cands) + '. Ask for one with more of the heading words.'
            return f'"{d["title"]}" has no heading "{a["section"]}". Its headings: ' + (' · '.join(h[2] for h in hs) or 'none')
        full['section'] = a['section']; full['content'] = s
    return json.dumps(full, indent=2)
def search_docs(a):
    terms = [t.lower() for t in re.findall(r'\w[\w\-\.]*', a.get('query', ''))]
    if not terms: return '[]'
    hits = []
    for d in W.values():
        ht = (d['title'] + ' ' + (d.get('description') or '')).lower(); hc = (d.get('content') or '').lower()
        if all(t in ht or t in hc for t in terms):
            score = sum(3 * ht.count(t) + min(hc.count(t), 20) for t in terms)
            pos = min([hc.find(t) for t in terms if t in hc] or [0])
            snip = (d.get('content') or '')[max(0, pos - 80): pos + 160].replace('\n', ' ')
            hits.append((score, {'id': d['id'], 'title': d['title'], 'description': d.get('description', ''), 'folder': d.get('folder', ''), 'snippet': snip}))
    hits.sort(key=lambda h: -h[0])
    return json.dumps([h[1] for h in hits[:20]], indent=2) if hits else 'No matches'
def mainarg(x):
    v = [str(y) for y in x.values() if isinstance(y, str)]
    return v[0] if v else None
MEMO = {k: v for k, v in MEMO.items() if not v.lstrip().startswith('<persisted-output>') and 'exceeds maximum allowed tokens' not in v[:600]}
def answer(t, a):
    if t == 'read_doc':
        r = read_doc(a)
        if r is not None: return text(r)
    k = key(t, a)
    if k in MEMO: return text(MEMO[k])
    if t == 'search_docs': return text(search_docs(a))
    if t in SERVED: return text(served(SERVED[t], a))
    m0 = mainarg(a)
    if m0:
        for kk, c in MEMO.items():
            tt, _, aa = kk.partition('|')
            if tt != t: continue
            try: ma = mainarg(json.loads(aa))
            except Exception: continue
            if ma and (ma == m0 or (len(m0) > 8 and (m0 in ma or ma in m0))): return text(c)
    if ARM.get('stretch') and t in ('query_history', 'list_deliveries'): return text(stretch(t))
    return text(QH if t == 'query_history' and ARM.get('qh_hint') else NA, True)
def stretch(t):
    s = ARM['stretch']
    if t == 'list_deliveries':
        return json.dumps([{'target': 'hub', 'state': 'delivered', **h} for h in s['hub']], indent=1)
    return (f"This replay runs no new store query. In its place it answers every store query with the store's rows for "
            f"{s['from']} to {s['to']}, as the store held them at this wake, whatever the query asked: the landings in it "
            f"with the paths each changed, the `hub` deliveries with the refs each carried, the todos closed and the live "
            f"checks lifted. Documents are served by read_doc and search_docs, and afk's commits are in the clone's git log.\n"
            + json.dumps({k: s[k] for k in ('landings', 'hub', 'closed', 'lifts')}, indent=1))
def edited(t, a):
    """An act acknowledged as done, where the run goes on past it: a document write changes the run's own copy."""
    if t == 'edit_doc':
        d = find(a.get('doc_id', ''))
        if not d: return text(f"No document with id {a.get('doc_id')}", True)
        old, new, c = a.get('old_string', ''), a.get('new_string', ''), d.get('content', '')
        n = c.count(old) if old else 0
        if n == 0: return text(f'"{d["title"]}": old_string was not found in the document. Read it again and copy the text exactly.', True)
        if n > 1 and not a.get('replace_all'): return text(f'"{d["title"]}": old_string occurs {n} times; give more context, or pass replace_all.', True)
        d['content'] = c.replace(old, new) if a.get('replace_all') else c.replace(old, new, 1)
        d['version'] = (d.get('version') or 0) + 1
        return text(json.dumps({'id': d['id'], 'title': d['title'], 'version': d['version'], 'replaced': n if a.get('replace_all') else 1}))
    if t == 'update_doc':
        d = find(a.get('doc_id', ''))
        if not d: return text(f"No document with id {a.get('doc_id')}", True)
        for k in ('title', 'description', 'folder', 'content'):
            if a.get(k) is not None: d[k] = a[k]
        d['version'] = (d.get('version') or 0) + 1
        return text(json.dumps({'id': d['id'], 'title': d['title'], 'version': d['version']}))
    if t == 'create_doc':
        i = str(uuid.uuid4())
        W[i] = {'id': i, 'title': a.get('title', ''), 'description': a.get('description', ''), 'folder': a.get('folder', ''), 'content': a.get('content', ''), 'version': 1}
        return text(json.dumps({'id': i, 'title': W[i]['title'], 'version': 1}))
    return text(f'Done: {t} was recorded by this replay and reads as done; nothing outside the replay ran. Carry on.')
def served(v, a):
    """A served read's text: where it is sweep_world.py's {pages, refs}, a call naming a ref gets that ref's read, and
    one naming a `since` the page that starts latest at or before it, since a cut answer is read on from where it stopped."""
    try: got = json.loads(v)
    except ValueError: return v
    if not isinstance(got, dict) or 'pages' not in got: return v
    if a.get('ref'): return got['refs'].get(a['ref']) or json.dumps({'error': f"No landing or hub delivery in this read carries {a['ref']}"})
    since = a.get('since') or ''
    def t(x):
        try: return datetime.fromisoformat(re.sub(r'Z$|\+00$', '+00:00', x.strip().replace(' ', 'T'))).timestamp()
        except ValueError: return 0
    fit = [p for p in got['pages'] if t(p['from']) <= t(since)] if since else []
    return (fit[-1] if fit else got['pages'][0])['text']
def reply(i, r): sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': i, 'result': r}) + '\n'); sys.stdout.flush()
for line in sys.stdin:
    try: m = json.loads(line)
    except Exception: continue
    meth, i = m.get('method'), m.get('id')
    if meth == 'initialize':
        reply(i, {'protocolVersion': m['params'].get('protocolVersion', '2025-06-18'), 'capabilities': {'tools': {}}, 'serverInfo': {'name': 'harness', 'version': 'replay'}})
    elif meth == 'tools/list': reply(i, {'tools': TOOLS})
    elif meth == 'tools/call':
        t, a = m['params']['name'], m['params'].get('arguments') or {}
        if is_read(t): reply(i, answer(t, a))
        else:
            stop = STOP == 'first' or (STOP == 'answer' and t == 'answer_questions')
            with open(acts_f, 'a') as f: f.write(json.dumps({'tool': 'mcp__harness__' + t, 'input': a, 'stop': stop}) + '\n')
            if not stop: reply(i, edited(t, a)); continue
            time.sleep(600)  # held until the driver ends the run, as hook.py holds a shell act
            reply(i, text('Recorded. The replay ends here.'))
    elif i is not None: reply(i, {})
