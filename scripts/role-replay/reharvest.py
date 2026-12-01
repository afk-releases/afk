#!/usr/bin/env python3
"""Harvest cases again, as harvest.py now reads them, and check each is still usable: reharvest.py CASE...
For a rig change that reads more of each session; a case no longer usable is named, for pick.py's next draw."""
import sys
from harvest import harvest
from lib import WORK, case_dir, load
from pick import usable

cases = {c['case']: c for c in load(f'{WORK}/sample.json')['cases']}
for n in sys.argv[1:]:
    h = harvest(cases[n]['session'], case_dir(n))
    why = usable(h, case_dir(n))
    print(n, 'shell', len(h.get('shell', {})), 'UNUSABLE: ' + why if why else 'ok', flush=True)
