#!/usr/bin/env python3
"""Which cases are runnable: runnable.py SET A -> each case of SET with A's ends and verdicts, and RUNNABLE where A
reached an act in at least 2 of its 3 runs (AFK-10876's reading of Decided 3 for AFK-10944). Where A's runs go on to the
end of their turn (`stop: end`, a sweep), a run counts where its turn ended, never at a cap, a timeout or a limit."""
import json, os, sys
from lib import WORK, case_dir, load

SET, A = sys.argv[1:3]
V = {'same': 'S', 'different_sound': 'D', 'miss': 'M'}
for c in [c for c in load(f'{WORK}/sample.json')['cases'] if c['arm'] == SET]:
    ends, vs, sweep = [], '', False
    for r in '123':
        R = f"{case_dir(c['case'])}/runs/{A}-{r}"
        if os.path.exists(f'{R}/summary.json'):
            sm = load(f'{R}/summary.json'); ends.append(sm['end']); sweep = sm.get('stop') == 'end'
        if os.path.exists(f'{R}/judge.json'): vs += V[load(f'{R}/judge.json')['verdict']['verdict']]
    acted = sum(e == ('turn ended' if sweep else 'act') for e in ends)
    print(c['case'], c['role'], c['title'][:44], '/'.join(ends), vs, 'RUNNABLE' if acted >= 2 else ('not runnable' if len(ends) == 3 else 'not run'))
