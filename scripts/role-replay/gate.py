#!/usr/bin/env python3
"""A gate for run_cases.sh (RR_GATE="python3 gate.py"): exits 1, saying why, where the batch should start no case.

Closed while $RR_WORK/hold exists (a stop of the session's own or a person's), while afk's meter guard holds new
starts on the product (its newest sweep_holds row, by seq, is a `meter` hold), while the account this session bills
is at a usage limit, or where its newest reading of a window (in the last hour) is at or past $RR_GATE_AT (default
0.8) of that window, read from the store's limit readings. RR_GATE_PAST_METER=1 skips the meter guard alone, for a
batch whose spend terms let it start under the guard; the hold, the usage limit and the windows still close it."""
import os, sys
from lib import WORK, lit, load, rows

AT = float(os.environ.get('RR_GATE_AT', '0.8'))
SID = os.environ.get('AFK_SESSION_ID') or sys.exit(print('no AFK_SESSION_ID: no account to read') or 1)
if os.path.exists(f'{WORK}/hold'): sys.exit(print('held:', open(f'{WORK}/hold').read().strip()) or 1)
PRODUCT = load(f'{WORK}/draws.json')['plan']['product_id']
held = [] if os.environ.get('RR_GATE_PAST_METER') == '1' else rows(f"SELECT hold, left(line, 200) FROM sweep_holds WHERE product_id = {lit(PRODUCT)} ORDER BY seq DESC LIMIT 1")
if held and held[0][0] == 'meter': sys.exit(print('the meter guard holds new starts:', held[0][1]) or 1)
acct = rows(f"SELECT a.id, a.usage_limit_until > now() FROM sessions s JOIN accounts a ON a.id = s.spawn_account_id WHERE s.id = {lit(SID)}")
if not acct: sys.exit(print('no account on this session') or 1)
if acct[0][1]: sys.exit(print('the account is at a usage limit') or 1)
for w, u, at in rows(f"""SELECT DISTINCT ON (l."window") l."window", l.utilization, l.at FROM limit_readings l
                         WHERE l.account_id = {lit(acct[0][0])} AND l.at > now() - interval '1 hour' ORDER BY l."window", l.at DESC"""):
    if u is not None and float(u) >= AT: sys.exit(print(f'the {w} window reads {u} at {at}') or 1)
