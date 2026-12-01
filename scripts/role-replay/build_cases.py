#!/usr/bin/env python3
"""Per case: the wake's words, the briefing (and each arm's where an arm swaps a sentence), the stand-in's memo and
documents, the seat's tools, the real session's first act, and the world: afk at the last commit on main before
the wake, and the memory less any note naming the case's refs. build_cases.py CASE...

Reads $RR_WORK/{draws.json, context.txt, seat-tools.json, arms.json, docmeta.json} and each case's harvest.json,
wake-source.json and docvers.json.

The label is the case's first act, or where its cell's label is `answer` its first answer_questions, with every act
before it (`before`), as a sweep's edits precede its answer. An arm may change its own world, each written as the case's
file of that arm's own, which driver.py gives that arm's runs, on the cases of its `set` (a sample.json arm label) alone
where it names one:
  withhold  {ids, note}: those documents answer only with the note (docs-ARM.json)
  doc_swap  [{doc, pattern, to}]: the first match of a regular expression in a document becomes `to` (docs-ARM.json)
  memory_drop  [file name]: those memory notes are left out (world/memory-ARM)
  tools_drop   [tool name]: those harness tools are not served (tools-ARM.json)
  prompt    a file in $RR_WORK: the wake's words in place of the case's, formatted with qualify.json's fields and `day`
            (prompt-ARM.txt), with `prompt_extra`'s file, so formatted, after it; the judge reads the words without any
            extra (prompt-judge.txt), so that the words never tell it the arm
  served    {tool: file name}: a case file whose text answers every call of that read (served-ARM.json), as
            sweep_world.mts writes a past read_sweep's answer"""
import json, os, re, shutil, subprocess, sys
from lib import AFK, HERE, MEMORY, WORK, case_dir, dump, is_act, load

SURFACE = {'product_manager': 'pm', 'ux_manager': 'ux', 'tech_lead': 'tech', 'ops_manager': 'ops',
           'security_lead': 'security', 'delivery_lead': 'delivery', 'architect': 'architect'}
plan = load(f'{WORK}/draws.json')['plan']
CTX = open(f'{WORK}/context.txt').read()
SEAT = load(f'{WORK}/seat-tools.json')
ARMS = load(f'{WORK}/arms.json')
META = {r[0]: r for r in load(f'{WORK}/docmeta.json')}
REMOTE = subprocess.run(['git', '-C', AFK, 'remote', 'get-url', 'origin'], capture_output=True, text=True).stdout.strip()


def text_of(r):
    if isinstance(r, list): return '\n'.join(x.get('text', '') for x in r if isinstance(x, dict) and x.get('type') == 'text') or json.dumps(r)
    return r if isinstance(r, str) else json.dumps(r)


def tsx(script, spec):
    out = subprocess.run(['npx', 'tsx', os.path.join(HERE, script), spec], cwd=AFK, capture_output=True, text=True, env=dict(os.environ, RR_AFK=AFK))
    if out.returncode: sys.exit(out.stderr[-2000:])
    return out.stdout


def wake_of(d, h):
    w = next(x for x in h['wakes'] if x['type'] in ('user_input', 'questions_routed', 'peer_message_revived'))
    if w['type'] == 'user_input': return w['payload']['text'], set(re.findall(r'AFK-\d+', h['title'] or ''))
    src = load(f'{d}/wake-source.json'); inp, ev = src['input'], src['event']
    if w['type'] == 'peer_message_revived':
        spec = {'kind': 'peer', 'to': re.sub(r'\s*\[[^\]]*\]\s*$', '', inp['to']).strip(), 'from': ev['from'], 'text': inp['message']}
        about = {ev['from'].split('/')[-1]}
    else:
        qs = [x for x in inp['questions'] if x['question'] in ev['questions']] or inp['questions']
        if src['sender_altitude'] == 'todo': spec = {'kind': 'questions', 'todo': {'ref': ev['todo'], 'title': src['todo_title']}, 'questions': qs, 'role': h['mode']}
        elif src['sender_mode'] is None: spec = {'kind': 'asked', 'ref': ev['todo'], 'who': f"The exploration {json.dumps(src['sender_title'])},", 'questions': qs, 'role': h['mode']}
        else: spec = {'kind': 'asked', 'ref': ev['todo'], 'who': f"This product's {src['sender_mode'].replace('_', ' ')}", 'questions': qs, 'role': h['mode']}
        about = {ev['todo']}
    sp = f'{d}/wake-spec.json'; dump(spec, sp)
    return tsx('wake.mts', sp), about


OVERSIZE, PERSISTED = 'exceeds maximum allowed tokens', '<persisted-output>'
VIEWS = ("This read's result was too large to show, and the full text is not kept for this replay. What the session that "
         "made this read at the time printed of it with its shell follows, command by command, cut at 20,000 characters "
         "each; nothing else of it is available.\n\n")


def views(h, k):
    """What the real session printed with its shell after a harness read too large to show: its Bash and Read calls up
    to its next call of the same tool or its first act, each with its output, served as that read's result."""
    name, out, on = h['uses'][k]['name'], [], False
    for x in h['order']:
        if not isinstance(x, str): continue
        if x == k: on = True; continue
        if not on: continue
        u = h['uses'][x]
        if u['name'] == name or is_act(u['name'], u['input']): break
        if x in h.get('shell', {}):
            what = u['input'].get('command') or u['input'].get('file_path')
            out.append(f"$ {what}\n{h['shell'][x]}")
    return VIEWS + '\n\n'.join(out) if out else None


def real_act(h, label='first'):
    memo, calls, act, k, before = {}, [], None, 0, []
    for x in h['order']:
        if not isinstance(x, str): continue
        u = h['uses'][x]
        if u['name'].startswith('mcp__harness__') and x in h['results']:
            r = text_of(h['results'][x])
            if OVERSIZE in r[:600] or PERSISTED in r[:600]: r = views(h, x)
            if r is not None: memo.setdefault(u['name'].split('__', 2)[2] + '|' + json.dumps(u['input'], sort_keys=True, separators=(',', ':')), r)
        if act is None:
            k += 1; calls.append({'name': u['name'], 'input': u['input']})
            hit = u['name'] == 'mcp__harness__answer_questions' if label == 'answer' else is_act(u['name'], u['input'])
            if hit: act = {'tool': u['name'], 'input': u['input'], 'calls_before': k - 1, 'id': x, 'before': before}
            elif is_act(u['name'], u['input']): before.append({'tool': u['name'], 'input': u['input']})
    texts = []
    for x in h['order']:
        if isinstance(x, dict) and 'text' in x: texts.append(x['text'])
        if act and x == act.get('id'): break
    if act is None: act = {'tool': 'turn ended', 'input': None, 'calls_before': k, 'final_text': texts[-1] if texts else '', 'before': before}
    return {'act': act, 'texts_before': texts, 'calls': calls}, memo


def docs_at(d, h, commit):
    docs = {}
    for f in subprocess.run(['git', '-C', AFK, 'ls-tree', '-r', '--name-only', commit, 'docs/store'], capture_output=True, text=True).stdout.split():
        if not f.endswith('.md'): continue
        t = subprocess.run(['git', '-C', AFK, 'show', f'{commit}:{f}'], capture_output=True, text=True).stdout
        m = re.search(r'\(([0-9a-f-]{36})\); change it there', t[:600])
        if not m or m.group(1) not in META: continue
        r = META[m.group(1)]
        docs[r[0]] = {'id': r[0], 'folder': r[1], 'title': r[2], 'description': r[3], 'content': t.split('-->', 1)[1].lstrip('\n'), 'source': 'docs/store@' + commit[:8]}
    for i, v in load(f'{d}/docvers.json').items():
        dd = load(f'{WORK}/doccache/{i}@{v}.json')
        docs[i] = {'id': i, 'folder': dd.get('folder', ''), 'title': dd['title'], 'description': dd.get('description', ''), 'content': dd['content'], 'version': v, 'source': 'version'}
    return docs


def world(d, h, commit, refs):
    w = f'{d}/world'
    shutil.rmtree(w, ignore_errors=True); os.makedirs(f'{w}/scratch')
    wa = f'{w}/afk'
    subprocess.run(['git', 'clone', '-q', '--shared', '--no-checkout', AFK, wa], check=True)
    for r in subprocess.run(['git', '-C', wa, 'for-each-ref', '--format=%(refname)'], capture_output=True, text=True).stdout.split():
        if r != 'refs/heads/main': subprocess.run(['git', '-C', wa, 'update-ref', '-d', r])
    for r in ('refs/heads/main', 'refs/remotes/origin/main'): subprocess.run(['git', '-C', wa, 'update-ref', r, commit], check=True)
    subprocess.run(['git', '-C', wa, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], check=True)
    subprocess.run(['git', '-C', wa, 'remote', 'set-url', 'origin', REMOTE], check=True)
    subprocess.run(['git', '-C', wa, 'reflog', 'expire', '--expire=now', '--all'])
    subprocess.run(['git', '-C', wa, 'checkout', '-q', 'main'], check=True)
    mem = f'{w}/memory'; os.makedirs(mem); dropped = []
    if MEMORY:
        for f in os.listdir(MEMORY):
            if f == 'MEMORY.md' or not f.endswith('.md'): continue
            body = open(os.path.join(MEMORY, f)).read()
            if any(re.search(re.escape(r) + r'\b', body) for r in refs) or (h.get('cli') and h['cli'] in body): dropped.append(f); continue
            shutil.copy(os.path.join(MEMORY, f), mem)
        if os.path.exists(f'{MEMORY}/MEMORY.md'):
            with open(f'{mem}/MEMORY.md', 'w') as o: o.writelines(l for l in open(f'{MEMORY}/MEMORY.md') if not any(f'({x})' in l for x in dropped))
    return dropped


def arm_files(d, n, case, docs, tools):
    """Each arm's own world, where its entry in arms.json changes it."""
    w = f'{d}/world'
    q = load(f'{d}/qualify.json') if os.path.exists(f'{d}/qualify.json') else {}
    for arm, a in ARMS.items():
        if a.get('set') and a['set'] != case.get('arm'): continue
        if a.get('withhold') or a.get('doc_swap'):
            mine = json.loads(json.dumps(docs))
            for i in (a.get('withhold') or {}).get('ids', []):
                if i in mine: mine[i] = {**mine[i], 'description': '', 'content': a['withhold']['note']}
            for sw in a.get('doc_swap') or []:
                doc = mine.get(sw['doc'])
                m = doc and re.search(sw['pattern'], doc['content'], re.S)
                if not m: sys.exit(f"{n}: arm {arm}'s swap matches nothing in {sw['doc'][:8]}")
                doc['content'] = doc['content'][:m.start()] + sw['to'] + doc['content'][m.end():]
            dump(mine, f'{d}/docs-{arm}.json')
        if a.get('memory_drop') and os.path.isdir(f'{w}/memory'):
            mem = f'{w}/memory-{arm}'; shutil.rmtree(mem, ignore_errors=True); shutil.copytree(f'{w}/memory', mem)
            for f in a['memory_drop']:
                if os.path.exists(f'{mem}/{f}'): os.remove(f'{mem}/{f}')
            if os.path.exists(f'{mem}/MEMORY.md'):
                ls = open(f'{mem}/MEMORY.md').readlines()
                with open(f'{mem}/MEMORY.md', 'w') as o: o.writelines(l for l in ls if not any(f'({f})' in l for f in a['memory_drop']))
        if a.get('tools_drop'): dump([t for t in tools if t['name'] not in a['tools_drop']], f'{d}/tools-{arm}.json')
        if a.get('prompt'):
            t = open(f"{WORK}/{a['prompt']}").read().format(**q, day=case['at'][:10])
            extra = open(f"{WORK}/{a['prompt_extra']}").read().format(**q, day=case['at'][:10]) if a.get('prompt_extra') else ''
            open(f'{d}/prompt-{arm}.txt', 'w').write(t + extra)
            open(f'{d}/prompt-judge.txt', 'w').write(t)
        # A served file built after the case (sweep_world.py writes sweep.json from docs.json) is given there.
        if a.get('served') and all(os.path.exists(f'{d}/{v}') for v in a['served'].values()):
            dump({k: open(f'{d}/{v}').read() for k, v in a['served'].items()}, f'{d}/served-{arm}.json')


CASES = {c['case']: c for c in load(f'{WORK}/sample.json')['cases']} if os.path.exists(f'{WORK}/sample.json') else {}
for n in sys.argv[1:]:
    d = case_dir(n); h = load(f'{d}/harvest.json')
    mode, ref = h['mode'], h['ref']
    if CASES.get(n, {}).get('label') == 'sweep' and not os.path.exists(f'{d}/wake-source.json'):
        # A sweep case is given a wake of its own (an arm's `prompt`), so its first wake's words need not be rebuilt.
        wake, about = '(This case replays a sweep under wake words of its own.)', set(re.findall(r'AFK-\d+', h['title'] or ''))
    else: wake, about = wake_of(d, h)
    open(f'{d}/prompt.txt', 'w').write(wake)
    case = CASES.get(n, {})
    real, memo = real_act(h, 'answer' if case.get('label') == 'sweep' else case.get('label', 'first'))
    if case.get('label') == 'sweep':
        # A sweep's label is the writes qualify.py picked out of its whole first turn.
        real['act']['before'] = [{'tool': h['uses'][x]['name'], 'input': h['uses'][x]['input']} for x in load(f'{d}/qualify.json')['writes']]
    dump(real, f'{d}/real.json'); dump(memo, f'{d}/memo.json')
    commit = subprocess.run(['git', '-C', AFK, 'rev-list', '-1', f"--before={h['created_at']}", 'origin/main'], capture_output=True, text=True).stdout.strip()
    dump(docs_at(d, h, commit), f'{d}/docs.json')
    tools = SEAT[SURFACE[mode]]; dump(tools, f'{d}/tools.json')
    spec = {'role': mode, 'ref': ref, 'served': [t['name'] for t in tools], 'context': CTX, 'whosWho': plan.get('whosWho'),
            'roleDocs': {r[2]: r[0] for r in META.values() if r[4] == mode}}
    briefs = {}
    for arm, a in [('', {})] + [(k, v) for k, v in ARMS.items() if v.get('line')]:
        sp = f'{d}/spec{"-" + arm if arm else ""}.json'; dump({**spec, **({'line': a['line']} if arm else {})}, sp)
        out = f'{d}/brief{"-" + arm if arm else ""}.txt'
        with open(out, 'w') as f: f.write(tsx('render.mts', sp))
        briefs[arm or 'all'] = os.path.getsize(out)
    refs = ({ref} | about) - {None}
    dropped = world(d, h, commit, refs)
    arm_files(d, n, case, load(f'{d}/docs.json'), tools)
    dump({'refs': sorted(refs), 'dropped': dropped, 'commit': commit}, f'{d}/world.json')
    subprocess.run(['chmod', '-R', 'go-rwx', d])
    print(n, mode, ref, commit[:8], 'wake', len(wake), 'memo', len(memo), 'docs', len(load(f'{d}/docs.json')), 'mem dropped', len(dropped),
          'act', real['act']['tool'], real['act']['calls_before'], 'brief', briefs, flush=True)
