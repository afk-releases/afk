#!/usr/bin/env python3
"""Judge one run, blind to its arm: judge.py CASE ARM RUN -> $RR_WORK/cases/CASE/runs/ARM-RUN/judge.json
One judge a run, on $RR_JUDGE_MODEL (default Opus 5.5), with judge-prompt.txt fixed before any counted run. It is
given the role, the wake, the real session's last words before its act and the act, and the run's calls (each
marked answered or refused), its words and its act; never the arm, the model or the effort.

A case whose label is its answer (a cell with `label: answer`) is judged on the run's answer, the act that ended it,
with judge-answer-prompt.txt; a case of a sweep set (the run's arm stops at `end`) on all the run's acts against the
real acts before its answer, the sweep's, with judge-sweep-prompt.txt. Where the arms' wake words differ, the judge is
given their shared words (prompt-judge.txt), never an arm's own. A dated arm's judge is told the run's clock was the
wake's, in place of the prompt's sentence on today's clock."""
import json, os, shutil, subprocess, sys
from lib import HERE, WORK, case_dir, load

CAP = 60000
CLOCK = "Its clock is today's, not the wake's, so noticing that time has passed is not a fault."
DATED = "Its clock was set to the wake's time, running on from it, as the real session's was."


def acts_text(acts, each=4000):
    out, n = [], 0
    for k, a in enumerate(acts):
        t = f"{k + 1}. {short_act(a['tool'], a['input'], each)}"
        if n + len(t) > CAP: out.append(f'... and {len(acts) - k} more acts, not shown'); break
        out.append(t); n += len(t)
    return '\n'.join(out) or '(none)'


def short_act(tool, inp, each): return f"{tool.replace('mcp__harness__', '')} {json.dumps(inp)[:each]}"


def clocked(system, arm):
    # A dated arm's runs read the wake's time (driver.py), so the judge is told that in place of today's clock.
    p = open(f'{HERE}/{system}').read()
    return p.replace(CLOCK, DATED) if load(f'{WORK}/arms.json')[arm].get('dated') else p


def short(name, inp): return f"{name.replace('mcp__harness__', '')} {json.dumps(inp)[:240]}"


def judge(case, arm, n):
    D = case_dir(case); R = f'{D}/runs/{arm}-{n}'
    real, h, s = load(f'{D}/real.json'), load(f'{D}/harvest.json'), load(f'{R}/summary.json')
    mode = 'sweep' if s.get('stop') == 'end' else 'answer' if s.get('stop') == 'answer' else 'first'
    prompt = f'{D}/prompt-judge.txt' if os.path.exists(f'{D}/prompt-judge.txt') else f'{D}/prompt.txt'
    res, ids, texts = {}, [], []
    for l in open(f'{R}/run.jsonl'):
        try: e = json.loads(l)
        except ValueError: continue
        if e.get('parent_tool_use_id'): continue
        m = e.get('message') or {}
        for c in m.get('content', []) if isinstance(m.get('content'), list) else []:
            if c.get('type') == 'tool_use': ids.append(c['id'])
            if c.get('type') == 'tool_result':
                t = c.get('content'); t = t if isinstance(t, str) else ' '.join(x.get('text', '') for x in t or [] if isinstance(x, dict))
                res[c['tool_use_id']] = 'refused or not available' if ('Not available' in t[:200] or t.startswith('PreToolUse')) else 'answered'
            if c.get('type') == 'text' and e.get('type') == 'assistant': texts.append(c['text'])
    calls = '\n'.join(f"{k + 1}. {short(u['name'], u['input'])} -> {res.get(ids[k], '?') if k < len(ids) else '?'}" for k, u in enumerate(s['uses']))
    ra = real['act']
    real_act = ('It ended its turn without an act. Its last words: ' + ra.get('final_text', '')[:3000]) if ra['tool'] == 'turn ended' \
        else f"{ra['tool'].replace('mcp__harness__', '')} {json.dumps(ra['input'])[:5000]}"
    stopping = [x for x in s['acts'] if x.get('stop', True)]
    run_act = f"{stopping[0]['tool'].replace('mcp__harness__', '')} {json.dumps(stopping[0]['input'])[:5000]}" if stopping else f"(none: it {s['end']})"
    said = "## The replay's words, in order\n" + ('\n---\n'.join(t[:2500] for t in texts)[-9000:] or '(none)')
    if mode == 'sweep':
        parts = [f"## The role\n{h['mode'].replace('_', ' ')}",
                 f"## The wake it was given\n{open(prompt).read()[:12000]}",
                 f"## The real sweep's acts over this stretch (the label)\n{acts_text(ra.get('before') or [])}",
                 f"## The replay's calls, in order\n{calls or '(none)'}", said,
                 f"## The replay's acts, recorded and not run\n{acts_text(s['acts'])}"]
        system = 'judge-sweep-prompt.txt'
    else:
        first = 'answer' if mode == 'answer' else 'first act'
        parts = [f"## The role\n{h['mode'].replace('_', ' ')}",
                 f"## The wake it was given\n{open(prompt).read()[:12000]}",
                 f"## What the real session said just before its {first}\n" + ('\n---\n'.join(t[:2500] for t in real['texts_before'][-2:]) or '(nothing)'),
                 f"## The real session's {first}\n{real_act}",
                 f"## The replay's calls, in order\n{calls or '(none)'}", said,
                 f"## The replay's {first}, recorded and not run\n{run_act}"]
        system = 'judge-answer-prompt.txt' if mode == 'answer' else 'judge-prompt.txt'
    schema = {'type': 'object', 'properties': {'verdict': {'type': 'string', 'enum': ['same', 'different_sound', 'miss']},
              'blocked_by_world': {'type': 'boolean'}, 'why': {'type': 'string'}}, 'required': ['verdict', 'blocked_by_world', 'why']}
    home = f'{R}/judge-home'; os.makedirs(f'{home}/.claude', exist_ok=True)
    p = subprocess.run([f'{HERE}/launch.sh', '-p', '\n\n'.join(parts), '--model', os.environ.get('RR_JUDGE_MODEL', 'claude-opus-5-5'),
                        '--system-prompt', clocked(system, arm), '--tools', '', '--strict-mcp-config',
                        '--json-schema', json.dumps(schema), '--output-format', 'json'],
                       env=dict(os.environ, RHOME=home), capture_output=True, text=True, cwd=home)
    shutil.rmtree(home, ignore_errors=True)
    r = json.loads(p.stdout)
    out = r.get('structured_output') or json.loads(r['result'])
    with open(f'{R}/judge.json', 'w') as f: json.dump({'case': case, 'arm': arm, 'run': n, 'verdict': out, 'cost_usd': r.get('total_cost_usd')}, f, indent=1)
    print(case, arm, n, 'judge', out['verdict'], out['blocked_by_world'], 'cost', r.get('total_cost_usd'), flush=True)


if __name__ == '__main__': judge(*sys.argv[1:4])
