#!/usr/bin/env python3
"""Draw a replay's cases: sample.py PLAN_JSON -> $RR_WORK/draws.json

PLAN_JSON: {"product": "<slug>", "since": "<iso>", "until": "<iso>", "seed": <int>,
            "cells": [{"arm": "<label>", "role": "<job>", "kind": "<title prefix>", "n": <int>}, ...]}
Each cell's candidates are the role's product sessions in the window whose title, refs replaced by AFK-n,
starts with the kind; they are ordered by a draw weighted by each session's spend (Efraimidis-Spirakis keys,
seeded), so pick.py can walk each cell in draw order and replace an unusable case with the next draw."""
import json, random, re, sys
from lib import WORK, dump, load, lit, rows

plan = load(sys.argv[1])
rng = random.Random(plan['seed'])
draws = []
for c in plan['cells']:
    # One read a cell, since a read returns at most 500 rows.
    pool = rows(f"""
WITH c AS (SELECT session_id, sum(cost_usd) usd FROM spend WHERE at >= {lit(plan['since'])} GROUP BY 1)
SELECT s.id, s.mode, s.title, s.created_at, coalesce(c.usd, 0)
FROM sessions s JOIN products p ON p.id = s.attach_id LEFT JOIN c ON c.session_id = s.id
WHERE s.altitude = 'product' AND p.slug = {lit(plan['product'])} AND s.mode = {lit(c['role'])}
  AND s.created_at >= {lit(plan['since'])} AND s.created_at < {lit(plan['until'])}
  AND starts_with(regexp_replace(split_part(s.title, ' · ', 1), 'AFK-[0-9]+', 'AFK-n', 'g'), {lit(c['kind'])})
ORDER BY s.created_at""")
    if len(pool) >= 500: raise SystemExit(f"{c['role']} {c['kind']}: 500 rows or more; narrow the window")
    keyed = sorted(pool, key=lambda r: -(rng.random() ** (1 / max(float(r[4]), 0.01))))
    draws.append({**c, 'order': [{'session': r[0], 'title': r[2], 'at': r[3], 'usd': round(float(r[4]), 2)} for r in keyed]})
    print(c['arm'], c['role'], c['kind'], 'n', c['n'], 'pool', len(pool))
dump({'plan': plan, 'draws': draws}, f'{WORK}/draws.json')
