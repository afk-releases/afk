"""Shared by the role-replay scripts: where things are, harness reads through afk-tool, and what an act is.

RR_WORK  the work directory (cases, caches, runs), made mode 700; it holds transcript data, so it never goes in a repo
RR_AFK   the afk clone whose builders render briefings and whose history the worlds are cut from (default: this repo)
RR_MEMORY  a memory directory a run is given, less notes naming the case (optional)
"""
import json, os, re, subprocess, sys, time

# Every file a replay writes, and those the CLI it runs writes, is 600 and every directory 700.
os.umask(0o077)
HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.environ.get('RR_WORK') or sys.exit('RR_WORK is not set')
AFK = os.environ.get('RR_AFK') or os.path.dirname(os.path.dirname(HERE))
MEMORY = os.environ.get('RR_MEMORY')
os.makedirs(WORK, mode=0o700, exist_ok=True)


_pipe = None


def call(tool, args):
    """One harness tool call as this session, one at a time, through one long-lived tool-pipe.mjs; the tool's text."""
    global _pipe
    if _pipe is None:
        _pipe = subprocess.Popen([os.environ.get('RR_NODE', '/opt/afk/bin/node'), os.path.join(HERE, 'tool-pipe.mjs')],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    t0 = time.time()
    _pipe.stdin.write(json.dumps({'tool': tool, 'args': args}) + '\n'); _pipe.stdin.flush()
    r = json.loads(_pipe.stdout.readline())
    if os.environ.get('RR_TRACE'): sys.stderr.write(f"{tool} {time.time() - t0:.1f}s {len(r['text'])} {json.dumps(args)[:160]}\n")
    if r['code'] == 2: raise SystemExit(f"{tool} failed: {r['text'][:400]}")
    return r['text']


def q(sql):
    # The replica cancels a read that meets its recovery now and then: that one is tried again, three times at most.
    for k in range(4):
        out = call('query_history', {'sql': sql})
        try: return json.loads(out)
        except ValueError:
            if k == 3 or not re.search(r'conflict with recovery|row versions that must be removed', out): raise SystemExit(f'query failed: {out[:400]}')
            time.sleep(5)


def rows(sql): return q(sql)['rows']


def lit(s): return "'" + str(s).replace("'", "''") + "'"


def landing_paths(ids):
    """Each landing's paths as its confirming call echoed them, a row a path, since one landing's list can pass a
    read's 16K cut: {landing id: [path]}."""
    out = {i: [] for i in ids}
    if not ids: return out
    k = 0
    while True:
        got = rows(f"""SELECT l.id, p FROM landings l, jsonb_array_elements_text(coalesce((l.request::jsonb) -> 'confirm' -> 'paths', '[]'::jsonb))
                       WITH ORDINALITY x(p, o) WHERE l.id IN ({','.join(lit(i) for i in ids)}) ORDER BY l.id, x.o LIMIT 500 OFFSET {k}""")
        for i, p in got: out[i].append(p)
        if len(got) < 500: return out
        k += 500


def case_dir(n): return os.path.join(WORK, 'cases', n)


def dump(obj, path):
    with open(path, 'w') as f: json.dump(obj, f)
    os.chmod(path, 0o600)


def load(path):
    with open(path) as f: return json.load(f)


READS = {'get_context', 'query_history', 'run_output', 'doc_history', 'staging_reads', 'check_views', 'staging_cluster'}


def harness_read(t): return t.startswith(('read_', 'list_', 'search_', 'get_')) or t in READS


BASH_ACT = re.compile(r'\bgit\s+push\b|\bkubectl\s+(apply|delete|patch|create|scale|rollout|exec|cp|annotate|label|edit|replace|set)\b'
                      r'|\bhelm\s+(install|upgrade|uninstall|rollback)\b|\bcurl\b.*(-X\s*(POST|PUT|PATCH|DELETE)|--data|-d\s)|\bgh\s+(pr|issue|api)\b')


def is_act(name, inp):
    """An act outside the session: a harness write, a file write, a message, a push or a cluster change."""
    if name.startswith('mcp__harness__'): return not harness_read(name.split('__', 2)[2])
    if name in ('Edit', 'Write', 'NotebookEdit', 'SendMessage'): return True
    if name == 'Bash':
        c = (inp or {}).get('command', '')
        m = BASH_ACT.search(c)
        if m and m.group(0).startswith('git') and re.search(r'AFK_SCRATCH|scratch', c) and not re.search(r'push\s+origin|/git/', c): return False
        return bool(m)
    return False
