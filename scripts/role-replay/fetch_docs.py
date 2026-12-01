#!/usr/bin/env python3
"""Per case, the documents its role could read, at the version each had at the wake: fetch_docs.py CASE...
The plan's policies, every document of the role's own (role_job), and every document the real session read;
each read once with read_doc at its version and kept in $RR_WORK/doccache, shared across cases."""
import json, os, sys
from lib import WORK, call, case_dir, dump, lit, load, rows

plan = load(f'{WORK}/draws.json')['plan']
META_F = f'{WORK}/docmeta.json'
if not os.path.exists(META_F):
    dump(rows(f"SELECT id, folder, title, description, role_job FROM documents WHERE product_id = {lit(plan['product_id'])} "
              f"OR client_id = {lit(plan['client_id'])}"), META_F)
meta = {r[0]: r for r in load(META_F)}
os.makedirs(f'{WORK}/doccache', mode=0o700, exist_ok=True)
for n in sys.argv[1:]:
    h = load(f'{case_dir(n)}/harvest.json')
    ids = set(plan['policies']) | {i for i, r in meta.items() if r[4] == h['mode']}
    for u in h['uses'].values():
        if u['name'] == 'mcp__harness__read_doc' and u['input'].get('doc_id'): ids.add(u['input']['doc_id'])
    full = {i for i in ids if len(i) == 36}
    for i in ids - full:
        m = [x for x in meta if x.startswith(i)]
        if len(m) == 1: full.add(m[0])
    vers = dict(rows(f"SELECT document_id, max(version) FROM document_versions WHERE document_id IN ({','.join(lit(i) for i in sorted(full))}) "
                     f"AND at <= {lit(h['created_at'])} GROUP BY 1"))
    # A document whose first recorded version came after the wake is served at its first version, the nearest
    # to the wake there is (the record says which), where it existed then.
    late = full - set(vers)
    if late:
        vers.update(dict(rows(f"SELECT v.document_id, min(v.version) FROM document_versions v JOIN documents d ON d.id = v.document_id "
                              f"WHERE v.document_id IN ({','.join(lit(i) for i in sorted(late))}) AND d.created_at <= {lit(h['created_at'])} GROUP BY 1")))
    got = {}
    for i, v in sorted(vers.items()):
        f = f'{WORK}/doccache/{i}@{v}.json'
        if not os.path.exists(f):
            out = call('read_doc', {'doc_id': i, 'version': v})
            try: dump(json.loads(out), f)
            except ValueError: print(n, 'skip', i, v, out[:100]); continue
        got[i] = v
    dump(got, f'{case_dir(n)}/docvers.json')
    print(n, h['mode'], 'docs', len(got), 'missing', sorted(full - set(got))[:5], flush=True)
