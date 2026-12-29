#!/usr/bin/env python3
"""One replay run: driver.py CASE ARM RUN -> $RR_WORK/cases/CASE/runs/ARM-RUN/{run.jsonl, acts.jsonl, summary.json}

The arm is $RR_WORK/arms.json's entry: {"model": "<model id>", "effort": "<level>" or null, "line": {...}?}. An effort
may be a map from role to level, for an arm run at each role's own dial. A null effort passes no --effort, so the CLI's own default applies, as for a role whose dial is unset. The run starts the
role's session afresh at the wake and stops at its first act outside itself (recorded, never run), at the end of
its turn, at 150 calls or after 50 minutes. Its cost is priced from each model call's usage at model-prices.ts's
rates, since a run stopped at its act has no result line. Output is read from the stream's\nmessage_delta, since a message's own usage counts its output as it starts.

An arm may also give `stop` (stub.py's: `first`, `answer` or `end`), `agents` (true lets the run start subagents) and
`subagent_model` (the model they run on), `minutes` and `calls` (its caps, 50 and 150 unless named), `qh_hint`
(stub.py's), and `qh_stretch`, where true the case's sweep-world.json (sweep_world.py's) given to stub.py as `stretch`. Where a case holds a file of the arm's own, `prompt-ARM.txt`, `docs-ARM.json`, `tools-ARM.json`,
`served-ARM.json` ({tool: text}) or `world/memory-ARM`, the run is given it in place of the case's own.

An arm with `dated` true runs the CLI with clock.so preloaded, so every read of the wall clock, the CLI's and its
shell's, starts at the case's wake time and runs on from it (clock.c; the .so is built into $RR_WORK on first use)."""
import json, os, select, shutil, signal, subprocess, sys, time
from datetime import datetime
from lib import HERE, WORK, case_dir, load

# src/lib/model-prices.ts: input, output and cache read per million tokens; a 5-minute write is 1.25x input, a 1-hour 2x.
RATES = {'claude-opus-5-5': (4, 20, 0.2), 'claude-opus-5-6': (4, 20, 0.2), 'claude-sonnet-5-5': (2, 10, 0.1), 'claude-haiku-5-5': (0.1, 0.5, 0.01)}


def price(model, u):
    i, o, r = RATES[model]
    cc = u.get('cache_creation') or {}
    w1h, w5m = cc.get('ephemeral_1h_input_tokens'), cc.get('ephemeral_5m_input_tokens')
    if w1h is None and w5m is None: w1h, w5m = 0, u.get('cache_creation_input_tokens', 0)
    return (u.get('input_tokens', 0) * i + u.get('output_tokens', 0) * o + (w1h or 0) * i * 2 + (w5m or 0) * i * 1.25
            + u.get('cache_read_input_tokens', 0) * r) / 1e6


def ctx(u): return (u or {}).get('input_tokens', 0) + (u or {}).get('cache_read_input_tokens', 0) + (u or {}).get('cache_creation_input_tokens', 0)


def clock(case, a):
    """The environment that sets a dated arm's clock to the case's wake: none for an arm that isn't dated."""
    if not a.get('dated'): return {}
    so = f'{WORK}/clock.so'
    if not os.path.exists(so):
        subprocess.run(['gcc', '-O2', '-fPIC', '-shared', '-nostdlib', '-fno-stack-protector', '-o', so, f'{HERE}/clock.c'], check=True)
    at = next(c['at'] for c in load(f'{WORK}/sample.json')['cases'] if c['case'] == case)
    return {'RR_CLOCK_SO': so, 'RR_CLOCK_OFFSET': str(int(datetime.fromisoformat(at).timestamp() - time.time()))}


def stopped(acts):
    """Whether an act that ends the run is recorded: a line still being written is read on the next look."""
    for l in open(acts):
        try:
            if json.loads(l).get('stop', True): return True
        except ValueError: pass
    return False


def arm_of(case, arm):
    """arms.json's entry, with an effort per role resolved to the case's role's own dial."""
    a = load(f'{WORK}/arms.json')[arm]
    if not isinstance(a.get('effort'), dict): return a
    role = next(c['role'] for c in load(f'{WORK}/sample.json')['cases'] if c['case'] == case)
    return {**a, 'effort': a['effort'].get(role)}


def run(case, arm, n):
    a = arm_of(case, arm)
    D = case_dir(case); W = f'{D}/world'; R = f'{D}/runs/{arm}-{n}'
    own = lambda name, ext: f'{D}/{name}-{arm}.{ext}' if os.path.exists(f'{D}/{name}-{arm}.{ext}') else f'{D}/{name}.{ext}'
    shutil.rmtree(R, ignore_errors=True); os.makedirs(R, mode=0o700)
    home = f'{R}/home'; os.makedirs(f'{home}/.claude', mode=0o700)
    acts = f'{R}/acts.jsonl'; open(acts, 'w').close()
    with open(f'{home}/.claude/settings.json', 'w') as f:
        json.dump({'hooks': {'PreToolUse': [{'matcher': '.*', 'hooks': [{'type': 'command', 'command': f'/usr/bin/python3 {HERE}/hook.py'}]}]},
                   'autoMemoryDirectory': f'{W}/memory-{arm}' if os.path.isdir(f'{W}/memory-{arm}') else f'{W}/memory',
                   'skipWebFetchPreflight': True}, f)
    stop = a.get('stop', 'first')
    with open(f'{R}/arm.json', 'w') as f:
        stretch = {k: v for k, v in load(f'{D}/sweep-world.json').items() if k != 'docs'} if a.get('qh_stretch') else None
        json.dump({'stop': stop, 'qh_hint': bool(a.get('qh_hint')), 'stretch': stretch,
                   'served': load(f'{D}/served-{arm}.json') if os.path.exists(f'{D}/served-{arm}.json') else {}}, f)
    cfg = f'{R}/mcp.json'
    with open(cfg, 'w') as f:
        json.dump({'mcpServers': {'harness': {'type': 'stdio', 'command': '/usr/bin/python3',
                                              'args': [f'{HERE}/stub.py', own('tools', 'json'), own('docs', 'json'), f'{D}/memo.json', acts, f'{R}/arm.json']}}}, f)
    brief = own('brief', 'txt')
    cmd = [f'{HERE}/launch.sh', '-p', open(own('prompt', 'txt')).read(), '--model', a['model'], *(['--effort', a['effort']] if a.get('effort') else []),
           '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--append-system-prompt-file', brief, '--mcp-config', cfg, '--strict-mcp-config',
           '--permission-mode', 'bypassPermissions', *(['--plugin-dir', os.environ['RR_PLUGIN']] if os.environ.get('RR_PLUGIN') else [])]
    env = dict(os.environ, **clock(case, a), RHOME=home, RIG_WORLD=W, RIG_ACTS=acts, RIG_STOP=stop, RIG_AGENTS='1' if a.get('agents') else '')
    env.pop('CLAUDE_CODE_SUBAGENT_MODEL', None)
    if a.get('subagent_model'): env['CLAUDE_CODE_SUBAGENT_MODEL'] = a['subagent_model']
    secs, most = 60 * a.get('minutes', 50), a.get('calls', 150)
    out = open(f'{R}/run.jsonl', 'w')
    p = subprocess.Popen(cmd, cwd=W, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    calls, end, t0, limit, buf = 0, 'turn ended', time.time(), None, b''
    done = False
    while not done:
        # The act is read off acts.jsonl, where hook.py and stub.py hold the CLI, before it sends another request.
        if os.path.getsize(acts) > 0 and stopped(acts): end = 'act'; break
        if time.time() - t0 > secs: end = 'timeout'; break
        if not select.select([p.stdout], [], [], 0.5)[0]: continue
        chunk = os.read(p.stdout.fileno(), 65536)
        if not chunk: break
        buf += chunk
        *lines, buf = buf.split(b'\n')
        for raw in lines:
            line = raw.decode('utf-8', 'replace')
            out.write(line + '\n'); out.flush()
            try: e = json.loads(line)
            except ValueError: continue
            if e.get('type') == 'rate_limit_event': limit = e.get('rate_limit_info')
            if e.get('type') == 'assistant' and not e.get('parent_tool_use_id'):
                calls += sum(1 for c in e['message'].get('content', []) if c.get('type') == 'tool_use')
            if e.get('type') == 'user' and not e.get('parent_tool_use_id') and calls >= most: end = f'{most} calls'; done = True; break
            if e.get('type') == 'result':
                r = (e.get('result') or '').lower()
                if 'limit' in r and ('hit your' in r or e.get('is_error')): end = 'limit'
                elif e.get('is_error'): end = 'error'
                done = True; break
    try: os.killpg(p.pid, signal.SIGTERM)
    except ProcessLookupError: pass
    p.wait(); out.close()
    msgs, order, uses, final, cur, sub = {}, [], [], {}, {}, set()
    for line in open(f'{R}/run.jsonl'):
        try: e = json.loads(line)
        except ValueError: continue
        if e.get('type') == 'stream_event':
            # Each thread's stream is read apart, a subagent's by its parent call, since their events interleave.
            ev, th = e.get('event') or {}, e.get('parent_tool_use_id')
            if ev.get('type') == 'message_start': cur[th] = (ev.get('message') or {}).get('id')
            if ev.get('type') == 'message_delta' and cur.get(th): final[cur[th]] = (ev.get('usage') or {}).get('output_tokens')
        if e.get('type') == 'assistant':
            m = e['message']
            if m['id'] not in msgs: order.append(m['id'])
            msgs[m['id']] = (m.get('model') or a['model'], dict(m.get('usage') or {}))
            if e.get('parent_tool_use_id'): sub.add(m['id'])
            if not e.get('parent_tool_use_id'):
                uses += [{'name': c['name'], 'input': c.get('input')} for c in m.get('content', []) if c.get('type') == 'tool_use']
    # A message's own usage counts its output as the message starts; the stream's message_delta has the whole of it.
    for k, v in final.items():
        if k in msgs and v is not None: msgs[k][1]['output_tokens'] = v
    cost = sum(price(md if md in RATES else a['model'], u) for md, u in msgs.values())
    first = msgs[order[0]][1] if order else {}
    s = {'case': case, 'arm': arm, 'run': n, 'model': a['model'], 'effort': a.get('effort'), 'end': end, 'calls': calls,
         'model_calls': len(msgs), 'cost_usd': round(cost, 4), 'output_tokens': sum(u.get('output_tokens', 0) for _, u in msgs.values()),
         'first_call_context': ctx(first), 'first_call_write': first.get('cache_creation_input_tokens', 0),
         'context_at_act': ctx(msgs[order[-1]][1]) if order else 0, 'acts': [json.loads(l) for l in open(acts)], 'uses': uses, 'stop': stop,
         'subagent_model_calls': len(sub), 'subagent_cost_usd': round(sum(price(md if md in RATES else a['model'], u) for k, (md, u) in msgs.items() if k in sub), 4),
         'rate_limit': limit, 'secs': round(time.time() - t0), 'clean_stop': True}
    with open(f'{R}/summary.json', 'w') as f: json.dump(s, f, indent=1)
    shutil.rmtree(home, ignore_errors=True)
    print(case, arm, n, end, 'calls', calls, 'cost', s['cost_usd'], 'ctx at act', s['context_at_act'], 'secs', s['secs'], flush=True)


if __name__ == '__main__': run(*sys.argv[1:4])
