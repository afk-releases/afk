#!/usr/bin/env python3
"""A past read_sweep's answers for each sweep case: sweep_world.py CASE... -> $RR_WORK/cases/CASE/sweep.json

What read_sweep (AFK-10938) would have answered at the wake, read from the case's stretch (qualify.json's `since` to
`until`): the landings, closed todos and lifted live checks between them, read through query_history with the
statements store/sweep-reads.ts makes, and each `hub` delivery between them with the refs its afk commit carries since
the delivery before it (the Afk-Todo trailers between the two commits). The documents are the case's own, as they
stood at the wake (docs.json). sweep_world.mts builds the answer with afk's own sweepAnswer, the diffs' names read
in this clone (RR_AFK) and an afk-deploy clone (RR_DEPLOY): the read from the stretch's start, each read on from where
a cut answer stopped, and each ref's read whole, which stub.py serves by a call's `since` and `ref`."""
import json, os, subprocess, sys
from lib import AFK, HERE, WORK, case_dir, dump, landing_paths, lit, load, rows

DEPLOY = os.environ.get('RR_DEPLOY') or sys.exit('RR_DEPLOY is not set: an afk-deploy clone')
plan = load(f'{WORK}/draws.json')['plan']
P = lit(plan['product_id'])


def git(repo, *a): return subprocess.run(['git', '-C', repo, *a], capture_output=True, text=True).stdout.strip()


def hub(since, until):
    got = rows(f"""SELECT * FROM (SELECT id, version, finished_at, lag(version) OVER (ORDER BY finished_at) FROM deliveries
                   WHERE product_id = {P} AND target = 'hub' AND state = 'delivered' AND finished_at <= {lit(until)}
                     AND finished_at > timestamptz {lit(since)} - interval '3 days') x WHERE finished_at > {lit(since)} ORDER BY finished_at""")
    out = []
    for i, ver, at, prev in got:
        sha = git(DEPLOY, 'show', f'{ver}:afk.commit')
        before = git(DEPLOY, 'show', f'{prev}:afk.commit') if prev else ''
        refs = None
        if sha and before:
            refs = sorted({r for r in git(AFK, 'log', '--format=%(trailers:key=Afk-Todo,valueonly)', f'{before}..{sha}').split() if r})
        out.append({'id': i, 'deliveredAt': at, 'repo': 'afk', 'sha': sha or ver, 'refs': refs})
    return out


for n in sys.argv[1:]:
    d = case_dir(n); q = load(f'{d}/qualify.json')
    since, until = q['since'], q['until']
    got = rows(f"""SELECT ref, repo_name, landed_sha, ended_at, id, (result::jsonb) -> 'checkedOn' ->> 'main' FROM landings
                   WHERE product_id = {P} AND state = 'landed' AND landed_sha IS NOT NULL AND ended_at > {lit(since)} AND ended_at <= {lit(until)}
                   ORDER BY ended_at, id""")
    paths = landing_paths([r[4] for r in got])
    lands = [{'ref': r[0], 'repoName': r[1], 'landedSha': r[2], 'landedAt': r[3], 'paths': paths[r[4]], 'base': r[5]} for r in got]
    closed = [{'ref': r[0], 'title': r[1], 'outcome': r[2], 'closedAt': r[3]}
              for r in rows(f"""SELECT ref, title, outcome, closed_at FROM todos WHERE product_id = {P} AND state = 'closed'
                                AND closed_at > {lit(since)} AND closed_at <= {lit(until)} ORDER BY closed_at, ref""")]
    lifts = [{'ref': r[0], 'title': r[1], 'at': r[2], 'target': r[3], 'commit': r[4], 'deliveryId': r[5], 'deliveryVersion': r[6], 'deliveredAt': r[7]}
             for r in rows(f"""SELECT t.ref, t.title, h.at, h.before ->> 'target' AS target, h.before ->> 'commit' AS commit, d.id AS did, d.version, d.finished_at
               FROM todo_history h JOIN todos t ON t.id = h.todo_id
               JOIN LATERAL (SELECT max(w.at) AS set_at FROM todo_history w WHERE w.todo_id = h.todo_id AND w.field = 'wait_on' AND w.id < h.id) s ON true
               JOIN LATERAL (SELECT d.id, d.version, d.finished_at FROM deliveries d WHERE d.product_id = t.product_id AND d.target = h.before ->> 'target'
                               AND d.state = 'delivered' AND d.finished_at <= h.at AND (s.set_at IS NULL OR d.finished_at >= s.set_at)
                             ORDER BY d.finished_at DESC LIMIT 1) d ON true
               WHERE h.id > coalesce((SELECT b.id FROM todo_history b WHERE b.at <= {lit(since)} ORDER BY b.id DESC LIMIT 1), 0)
                 AND t.product_id = {P} AND h.field = 'wait_on' AND h.at > {lit(since)} AND h.at <= {lit(until)} AND h.by_kind = 'platform'
                 AND h.before ->> 'kind' = 'delivery' AND coalesce(h.before ->> 'own', 'false') <> 'true'
                 AND h.before ->> 'impossible' IS NULL AND h.after IS NULL ORDER BY h.at, h.id""")]
    docs = [{'id': x['id'], 'title': x['title'], 'version': x.get('version') or 0, 'content': x['content']} for x in load(f'{d}/docs.json').values()]
    world = {'product': plan['product'], 'from': since, 'to': until, 'landings': lands, 'hub': hub(since, until), 'hubFrom': since,
             'closed': closed, 'lifts': lifts, 'docs': docs}
    dump(world, f'{d}/sweep-world.json')
    out = subprocess.run(['npx', 'tsx', os.path.join(HERE, 'sweep_world.mts'), f'{d}/sweep-world.json'], cwd=AFK, capture_output=True, text=True,
                         env=dict(os.environ, RR_AFK=AFK, RR_DEPLOY=DEPLOY))
    if out.returncode: sys.exit(out.stderr[-2000:])
    open(f'{d}/sweep.json', 'w').write(out.stdout)
    for arm, a in load(f'{WORK}/arms.json').items():
        if 'sweep.json' in (a.get('served') or {}).values():
            dump({k: open(f'{d}/{v}').read() for k, v in a['served'].items()}, f'{d}/served-{arm}.json')
    got = json.loads(out.stdout); a = json.loads(got['pages'][0]['text'])
    print(n, since, until, 'landings', len(a['landings']), 'hub', len(a['hubDeliveries']), 'closed', len(a['closed']), 'lifts', len(a['lifts']),
          'pages', len(got['pages']), 'refs', len(got['refs']), 'chars', len(got['pages'][0]['text']), flush=True)
