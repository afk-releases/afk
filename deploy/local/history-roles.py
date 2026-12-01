#!/usr/bin/env python3
"""
query_history's two roles on the local sample's afk-pg (AFK-10248): what
up.sh applies once, as superuser, to a sample whose afk-pg was made before
the hub's values turned history on, since the chart's postInitSQL runs only
at initdb. Standard library only.

  python3 deploy/local/history-roles.py <afk-hub's manifest> <dir>

Reads the statements from the afk-hub release's manifest (`helm get
manifest`), as the chart rendered them for afk-pg's initdb, so the sample
applies the chart's own, and writes three files into <dir>:

  apply.sql   those statements, less the CREATE ROLEs: afk-pg's managed
              roles make the roles on a cluster made before;
  check.sql   one row, how many of them don't hold;
  grants.sql  one row, how many of the two roles can't read the board's
              todos: afk's server grants them at boot, and only where both
              roles exist by then.

It prints the board's database, or nothing where history is off.
"""
import re
import sys

manifest, out = sys.argv[1:]
docs = open(manifest).read().split("\n---\n")
cluster = next((d for d in docs if re.search(r"(?m)^kind: Cluster$", d) and re.search(r"(?m)^  name: afk-pg$", d)), None)
if cluster is None:
    sys.exit("afk-hub's manifest has no Cluster afk-pg")


def items(key):
    m = re.search(rf"(?m)^( *){key}:\n((?:\1  - .*\n?)+)", cluster)
    return [line.strip()[2:] for line in m[2].splitlines()] if m else []


cluster_sql, database_sql = items("postInitSQL"), items("postInitApplicationSQL")
if not cluster_sql:
    sys.exit(0)
database = re.search(r"(?m)^ +initdb:\n +database: (\S+)$", cluster)[1]

roles, apply, holds = [], [], []
for statement in cluster_sql + database_sql:
    if m := re.fullmatch(r"CREATE ROLE (\w+) NOLOGIN", statement):
        roles.append(m[1])
        continue
    apply.append(statement)
    if m := re.fullmatch(r"ALTER ROLE (\w+) SET (\w+) = '?([^']*)'?", statement):
        holds.append(
            "EXISTS (SELECT 1 FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole"
            f" WHERE r.rolname = '{m[1]}' AND s.setdatabase = 0 AND '{m[2]}={m[3]}' = ANY (s.setconfig))"
        )
    elif m := re.fullmatch(r"REVOKE EXECUTE ON FUNCTION (.+) FROM PUBLIC", statement):
        holds += [f"NOT has_function_privilege('{role}', '{m[1]}', 'EXECUTE')" for role in roles]
    elif m := re.fullmatch(r"GRANT EXECUTE ON FUNCTION (.+) TO (\w+)", statement):
        holds.append(f"has_function_privilege('{m[2]}', '{m[1]}', 'EXECUTE')")
    else:
        sys.exit(f"history-roles.py can't check afk-pg's initdb statement: {statement}")
if not roles:
    sys.exit("afk-pg's postInitSQL makes no role")


def count_false(conditions):
    rows = ",\n  ".join(f"({c})" for c in conditions)
    return f"SELECT count(*) FILTER (WHERE NOT ok) FROM (VALUES\n  {rows}\n) AS v(ok);\n"


open(f"{out}/apply.sql", "w").write("".join(f"{s};\n" for s in apply))
open(f"{out}/check.sql", "w").write(count_false(holds))
open(f"{out}/grants.sql", "w").write(count_false([f"has_table_privilege('{r}', 'todos', 'SELECT')" for r in roles]))
print(database)
