#!/usr/bin/env python3
"""The laptop kit's triage (AFK-4412): is afk healthy, in one read-only sweep.

Run by an Admin's Claude Code from an installation's `breakglass/` directory,
on their own machine, as their own sign-in (their cloud login and kubectl),
when afk's own routes can't act. It needs nothing of afk: not the hub's
server, OpenBao, a cell or afk's git remote. Standard library only, so a
Mac's stock python3 runs it.

    triage.py [--root DIR] [--hub DIR] [--hub-namespaces A,B]   the sweep
    triage.py map                        the installation's map, as it reads it
    triage.py sql 'SELECT ...'           one query of the person's own (the hook asks first)

It reads the installation's layout (afk's `examples/azure/` is the
shape): `<hub>/hub.env` and its values, each `cells/*/cell.env` whose HUB is
that hub, and the installation's own `breakglass/map.env`, which holds only
what no values file says:

    OWN_CELLS="a b"          cells that serve the operator's own clients
    AGREEMENT_<cell>="<document id> <YYYY-MM-DD> <client>"
    CLIENTS_<cell>="<client id> ..."   a shared cell, and the operator's own clients on it
    AGREEMENT_<cell>__<client id, dashes as underscores>="<document id> <YYYY-MM-DD> <client>"

A cell run for another client is read only while its AGREEMENT line stands,
citing that client's agreement in its own tree (the Security standard's
break-glass bullet). Any other cell is skipped, and no call reaches it.

A cell whose map names its clients (CLIENTS_<cell>) serves several, and is
read by client id, the value of each namespace's afk.dev-squad.com/client
label (AFK-11320): its nodes, the cell's own namespace less the pods labelled
with another client, and of the namespaces labelled with the cell only those
of an own or agreeing client, or with no client label. At each run triage
writes breakglass/kit-reads.json beside the map: for each shared cell's
context, the namespaces the kit may read (every namespace there but other
clients') and the pods in the cell's own namespace it may and may not read,
stamped with the map's digest. hooks/guard.py judges kubectl and helm on that
context by it.

The store is read through a port-forward to afk-pg-ro as afk_history, a
fresh one for each query (AFK-6014). The role's password is read from its Secret into this process alone and reaches
psql only through a mode-600 passfile in a private directory, removed at
exit, Ctrl-C and SIGTERM included: never argv, an environment variable or
the output. Only the fixed queries below run, of ids, states, counts and
times, never a payload or a body.
"""

import argparse
import base64
import csv
import glob
import hashlib
import io
import json
import os
import re
import shutil
import signal
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timedelta, timezone

CELL_LABEL = "afk.dev-squad.com/cell"
CLIENT_LABEL = "afk.dev-squad.com/client"
READS_FILE = "kit-reads.json"
# Pods triage leaves out of its reads, by (context, namespace): another
# client's, in a shared cell's own namespace (AFK-11320).
HIDDEN_PODS = {}
SESSION_LABEL = "afk.dev-squad.com/session"
HUB_NAMESPACES = ["afk", "openbao"]
HISTORY_ROLE = "afk_history"
HISTORY_SECRET = "afk-pg-history"
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
AGREEMENT = re.compile(r"^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+(\d{4}-\d{2}-\d{2})\s+(\S.*)$")
TIMEOUT = 30

# The fixed queries: ids, states, counts and times alone.
Q_CELLS = """
SELECT name, last_seen_at, paused_at, forgotten_at, now() AS store_now
FROM cells ORDER BY name;
"""

# Starts and failures by cell and hour, over the last 24 hours: each start
# whose pod the cell made (`cell_start`), each session's failure (`error`),
# and each Do whose last start failed. A session's cell is its product's
# client's cell, read through ids alone.
Q_STARTS = """
WITH ev AS (
  SELECT e.session_id, e.type, date_trunc('hour', e.created_at) AS hour
  FROM session_events e
  WHERE e.type IN ('cell_start', 'error') AND e.created_at > now() - interval '24 hours'
), placed AS (
  SELECT ev.hour, ev.type, COALESCE(pp.client_id, tp.client_id) AS client_id
  FROM ev
  JOIN sessions s ON s.id = ev.session_id
  LEFT JOIN products pp ON s.altitude = 'product' AND pp.id = s.attach_id
  LEFT JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
  LEFT JOIN products tp ON tp.id = t.product_id
  UNION ALL
  SELECT date_trunc('hour', t.start_failed_at), 'do_start_failed', p.client_id
  FROM todos t JOIN products p ON p.id = t.product_id
  WHERE t.start_failed_at > now() - interval '24 hours'
)
SELECT COALESCE(c.name, '(no cell)') AS cell, to_char(p.hour, 'YYYY-MM-DD HH24:00') AS hour,
  count(*) FILTER (WHERE p.type = 'cell_start') AS starts,
  count(*) FILTER (WHERE p.type = 'error') AS errors,
  count(*) FILTER (WHERE p.type = 'do_start_failed') AS do_start_failures
FROM placed p
LEFT JOIN clients cl ON cl.id = p.client_id
LEFT JOIN cells c ON c.id = cl.cell_id
GROUP BY 1, 2 ORDER BY 1, 2;
"""

# The store's state of each session a Sandbox is held Running for.
Q_SESSIONS = """
SELECT id, status FROM sessions WHERE id IN ({ids}) ORDER BY id;
"""

# What a person's own query may not do. The replica is read-only and the role
# reads only, so this refuses early, never alone.
WRITE_SQL = re.compile(
    r"\b(insert|update|delete|drop|alter|truncate|create|grant|revoke|copy|vacuum|call|do|merge|reindex|cluster|refresh|lock|comment|security\s+label|set\s+role|set\s+session|reset|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|lo_\w+|dblink\w*)\b",
    re.I,
)


# ---------------------------------------------------------------- the map


def read_env(path):
    """A KEY=value file, as the installation's env files are written."""
    out = {}
    if not os.path.isfile(path):
        return out
    with open(path) as f:
        for line in f:
            line = line.strip()
            m = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)=(.*)$", line)
            if not m or line.startswith("#"):
                continue
            v = m.group(2).strip()
            if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
                v = v[1:-1]
            out[m.group(1)] = v
    return out


def _scalar(v):
    v = v.strip()
    if v[:1] in "\"'":
        q = v[0]
        end = v.find(q, 1)
        return v[1:end] if end > 0 else v[1:]
    return v.split(" #")[0].strip()


def flat_values(path):
    """A values file's block-mapping scalars by dotted key ('hostnames.board').

    Enough of YAML for what the kit reads, with no library: lists and flow
    mappings are skipped, never guessed at."""
    out = {}
    if not os.path.isfile(path):
        return out
    stack = []
    with open(path) as f:
        for raw in f:
            if not raw.strip() or raw.lstrip().startswith("#"):
                continue
            indent = len(raw) - len(raw.lstrip(" "))
            body = raw.strip()
            while stack and stack[-1][0] >= indent:
                stack.pop()
            if body.startswith("-"):
                stack.append((indent, None))
                continue
            m = re.match(r"^(\"[^\"]+\"|'[^']+'|[A-Za-z0-9_./-]+):(?:\s+(.*))?$", body)
            if not m:
                continue
            key = m.group(1).strip("\"'")
            val = (m.group(2) or "").strip()
            if None in [k for _, k in stack]:
                continue
            dotted = ".".join([k for _, k in stack] + [key])
            if val and not val.startswith(("{", "[", "|", ">", "#")):
                out[dotted] = _scalar(val)
            elif not val or val.startswith("#"):
                stack.append((indent, key))
    return out


def find_root(start):
    d = os.path.abspath(start)
    while True:
        if os.path.isfile(os.path.join(d, "afk.commit")) and os.path.isdir(os.path.join(d, "cells")):
            return d
        up = os.path.dirname(d)
        if up == d:
            return None
        d = up


def agreement_of(line):
    m = AGREEMENT.match(line or "")
    return {"document": m.group(1), "date": m.group(2), "client": m.group(3)} if m else None


def shared_agreements(kit, key):
    """A shared cell's AGREEMENT_<cell>__<client> lines, each with its client
    id, and whether any doesn't read as one."""
    prefix = "AGREEMENT_%s__" % key
    lines = [(k[len(prefix):].replace("_", "-"), agreement_of(v)) for k, v in sorted(kit.items()) if k.startswith(prefix)]
    return [dict(a, clientId=client) for client, a in lines if a], any(a is None for _, a in lines)


def cell_access(kit, name, own):
    """How the map lets the kit read a cell: own, by agreement, shared by
    client (AFK-11320), or not at all."""
    key = name.replace("-", "_")
    if "CLIENTS_" + key in kit:
        agreements, malformed = shared_agreements(kit, key)
        return {"own": False, "agreement": None, "agreementMalformed": malformed, "shared": True,
                "clients": kit["CLIENTS_" + key].split(), "agreements": agreements, "read": True}
    line = kit.get("AGREEMENT_" + key)
    agreement = agreement_of(line)
    return {"own": name in own, "agreement": agreement, "agreementMalformed": bool(line) and agreement is None, "shared": False,
            "clients": [], "agreements": [], "read": name in own or agreement is not None}


def map_digest(root):
    """The map's sha256, which each entry of kit-reads.json is stamped with:
    the guard reads an entry whose stamp isn't the map's as unread."""
    path = os.path.join(root, "breakglass", "map.env")
    return hashlib.sha256(open(path, "rb").read()).hexdigest() if os.path.isfile(path) else None


def read_map(root, hub="hub", hub_namespaces=None):
    hubdir = os.path.join(root, hub)
    henv = read_env(os.path.join(hubdir, "hub.env"))
    hvals = flat_values(os.path.join(hubdir, henv.get("AFK_HUB_VALUES", "values.yaml")))
    kit = read_env(os.path.join(root, "breakglass", "map.env"))
    own = set(kit.get("OWN_CELLS", "").split())
    cells = []
    for envfile in sorted(glob.glob(os.path.join(root, "cells", "*", "cell.env"))):
        cdir = os.path.dirname(envfile)
        env = read_env(envfile)
        if os.path.realpath(os.path.join(cdir, env.get("HUB", ""))) != os.path.realpath(hubdir):
            continue
        name = env.get("CELL_NAME") or os.path.basename(cdir)
        vals = flat_values(os.path.join(cdir, env.get("CELL_VALUES", "values.yaml")))
        cells.append(dict({
            "name": name,
            "displayName": vals.get("displayName", name),
            "dir": os.path.relpath(cdir, root),
            "context": env.get("CELL_KUBE_CONTEXT"),
            "namespace": "afk-cell-" + name,
            "quota": {k[len("clientQuota."):]: v for k, v in vals.items() if k.startswith("clientQuota.")},
            "sessionBudget": vals.get("sessionBudget"),
        }, **cell_access(kit, name, own)))
    return {
        "root": root,
        "mapDigest": map_digest(root),
        "hub": {
            "dir": hub,
            "name": hvals.get("name"),
            "context": henv.get("AFK_KUBE_CONTEXT"),
            "namespaces": hub_namespaces or HUB_NAMESPACES,
            "door": hvals.get("hostnames.board"),
            "database": hvals.get("postgres.database", "afk"),
        },
        "cells": cells,
    }


# ---------------------------------------------------------------- kubectl


class Unread(Exception):
    pass


def kubectl(context, args, parse=True):
    cmd = ["kubectl", "--request-timeout=20s"] + (["--context", context] if context else []) + args
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=TIMEOUT)
    except FileNotFoundError:
        raise Unread("kubectl isn't on PATH")
    except subprocess.TimeoutExpired:
        raise Unread("kubectl timed out")
    if r.returncode != 0:
        first = (r.stderr.strip().splitlines() or ["exit %d" % r.returncode])[0]
        raise Unread(first[:300])
    if not parse:
        return r.stdout
    try:
        return json.loads(r.stdout)
    except ValueError:
        raise Unread("kubectl answered something that isn't JSON")


def items(context, kind, namespace=None, extra=()):
    args = ["get", kind] + (["-n", namespace] if namespace else []) + list(extra) + ["-o", "json"]
    return [i for i in kubectl(context, args).get("items", []) if not hidden(i, HIDDEN_PODS.get((context, namespace)))]


def hidden(item, pods):
    """Whether an item is, or is an event about, a pod triage leaves out."""
    subject = item.get("involvedObject") or dict(item.get("metadata", {}), kind="Pod")
    return bool(pods) and subject.get("kind") == "Pod" and subject.get("name") in pods


def parse_time(s):
    if not s:
        return None
    try:
        return datetime.strptime(s.replace(".000000", "").split(".")[0].rstrip("Z"), "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def store_time(s):
    return parse_time(s.replace(" ", "T")[:19]) if s else None


UNITS = {"Ki": 2**10, "Mi": 2**20, "Gi": 2**30, "Ti": 2**40, "k": 1e3, "M": 1e6, "G": 1e9, "T": 1e12, "m": 1e-3}


def quantity(q):
    m = re.match(r"^([0-9.]+)([A-Za-z]*)$", str(q).strip())
    if not m:
        return None
    return float(m.group(1)) * UNITS.get(m.group(2), 1)


def ago(t, now):
    if t is None:
        return "never"
    s = int((now - t).total_seconds())
    if s < 120:
        return "%d s ago" % s
    if s < 7200:
        return "%d min ago" % (s // 60)
    return "%.1f h ago" % (s / 3600)


# ---------------------------------------------------------------- the reads


def read_nodes(ctx, out):
    try:
        nodes = items(ctx, "nodes")
    except Unread as e:
        out.append("  nodes: couldn't read (%s)" % e)
        return
    pools = {}
    bad = []
    for n in nodes:
        labels = n["metadata"].get("labels", {})
        pool = (labels.get("kubernetes.azure.com/agentpool") or labels.get("eks.amazonaws.com/nodegroup")
                or labels.get("karpenter.sh/nodepool") or labels.get("nodepool") or "-")
        conds = {c["type"]: c["status"] for c in n.get("status", {}).get("conditions", [])}
        ready = conds.get("Ready") == "True"
        p = pools.setdefault(pool, [0, 0])
        p[0] += 1
        p[1] += 1 if ready else 0
        pressure = [t for t, s in conds.items() if t != "Ready" and s == "True"]
        if not ready or pressure or n.get("spec", {}).get("unschedulable"):
            bad.append("    %s (%s): %s%s%s" % (n["metadata"]["name"], pool, "Ready" if ready else "NOT Ready",
                                              ", " + ", ".join(pressure) if pressure else "",
                                              ", cordoned" if n.get("spec", {}).get("unschedulable") else ""))
    out.append("  nodes: " + ("; ".join("%s %d/%d Ready" % (k, v[1], v[0]) for k, v in sorted(pools.items())) or "none"))
    out.extend(bad)


def read_pods(ctx, ns, now, out):
    try:
        pods = items(ctx, "pods", ns)
    except Unread as e:
        out.append("    pods: couldn't read (%s)" % e)
        return
    bad = []
    for p in pods:
        st = p.get("status", {})
        phase = st.get("phase")
        if phase == "Succeeded":
            continue
        cs = st.get("containerStatuses", []) or []
        ready = phase == "Running" and cs and all(c.get("ready") for c in cs)
        if ready:
            continue
        why = phase or "?"
        for c in cs:
            w = (c.get("state") or {}).get("waiting") or (c.get("state") or {}).get("terminated")
            if w and w.get("reason"):
                why = w["reason"]
                break
        for c in st.get("conditions", []) or []:
            if c.get("type") == "PodScheduled" and c.get("status") == "False":
                why = "%s: %s" % (c.get("reason", "Unschedulable"), (c.get("message") or "")[:160])
        restarts = sum(c.get("restartCount", 0) for c in cs)
        bad.append("      %s: %s, restarts %d, made %s" % (p["metadata"]["name"], why, restarts,
                                                         ago(parse_time(p["metadata"].get("creationTimestamp")), now)))
    out.append("    pods: %d, %d not Ready" % (len(pods), len(bad)))
    out.extend(bad[:20])
    if len(bad) > 20:
        out.append("      ... and %d more" % (len(bad) - 20))


def read_quotas(ctx, ns, out):
    try:
        quotas = items(ctx, "resourcequotas", ns)
    except Unread as e:
        out.append("    quotas: couldn't read (%s)" % e)
        return
    for q in quotas:
        hard = q.get("status", {}).get("hard", {})
        used = q.get("status", {}).get("used", {})
        parts = []
        for res in sorted(hard):
            h, u = quantity(hard[res]), quantity(used.get(res, "0"))
            share = (u / h) if h else (1.0 if u else 0.0)
            mark = " FULL" if share >= 1 else (" near" if share >= 0.9 else "")
            parts.append("%s %s/%s%s" % (res, used.get(res, "0"), hard[res], mark))
        out.append("    quota %s: %s" % (q["metadata"]["name"], "; ".join(parts)))


def read_events(ctx, ns, now, out):
    try:
        evs = items(ctx, "events", ns, ["--field-selector", "type=Warning"])
    except Unread as e:
        out.append("    events: couldn't read (%s)" % e)
        return
    groups = {}
    for e in evs:
        t = parse_time(e.get("lastTimestamp") or (e.get("series") or {}).get("lastObservedTime") or e.get("eventTime")
                       or e["metadata"].get("creationTimestamp"))
        if t is None or now - t > timedelta(hours=1):
            continue
        obj = e.get("involvedObject", {})
        g = groups.setdefault((e.get("reason"), obj.get("kind")), {"count": 0, "name": obj.get("name"), "message": e.get("message", "")})
        g["count"] += e.get("count") or (e.get("series") or {}).get("count") or 1
    if groups:
        out.append("    Warning events in the last hour:")
        for (reason, kind), g in sorted(groups.items(), key=lambda kv: -kv[1]["count"]):
            out.append("      %s x%d on %s %s: %s" % (reason, g["count"], kind, g["name"], " ".join(g["message"].split())[:240]))


def read_namespace(ctx, ns, now, out):
    out.append("  %s" % ns)
    read_pods(ctx, ns, now, out)
    read_quotas(ctx, ns, out)
    read_events(ctx, ns, now, out)


def read_sandboxes(ctx, ns, held, out):
    try:
        sbs = items(ctx, "sandboxes.agents.x-k8s.io", ns)
    except Unread as e:
        out.append("    Sandboxes: couldn't read (%s)" % e)
        return
    running = 0
    for sb in sbs:
        if (sb.get("spec") or {}).get("operatingMode") == "Suspended" or sb["metadata"].get("deletionTimestamp"):
            continue
        running += 1
        session = sb["metadata"].get("labels", {}).get(SESSION_LABEL)
        if session and UUID.match(session):
            held.append({"namespace": ns, "sandbox": sb["metadata"]["name"], "session": session})
    out.append("    Sandboxes: %d, %d Running" % (len(sbs), running))


def seal_status(ctx):
    """OpenBao's sys/seal-status, which answers without a token, through a port-forward."""
    with forward(ctx, "openbao", "svc/openbao", 8200) as port:
        tls = ssl.create_default_context()
        tls.check_hostname = False
        tls.verify_mode = ssl.CERT_NONE  # localhost through the forward; nothing is sent
        with urllib.request.urlopen("https://127.0.0.1:%d/v1/sys/seal-status" % port, timeout=10, context=tls) as r:
            s = json.load(r)
    if s.get("sealed"):
        return "SEALED, %s of %s unseal keys given" % (s.get("progress", 0), s.get("t", "?"))
    return "unsealed"


def read_hub(m, now, out, cells_held):
    hub = m["hub"]
    ctx = hub["context"]
    out.append("== hub %s (context %s)" % (hub.get("name") or hub["dir"], ctx))
    read_nodes(ctx, out)
    for ns in hub["namespaces"]:
        read_namespace(ctx, ns, now, out)
    try:
        c = kubectl(ctx, ["-n", hub["namespaces"][0], "get", "clusters.postgresql.cnpg.io", "afk-pg", "-o", "json"])
        st = c.get("status", {})
        out.append("  afk-pg: %s, %s of %s instances ready, primary %s" % (st.get("phase"), st.get("readyInstances", 0),
                                                                        c.get("spec", {}).get("instances"), st.get("currentPrimary")))
    except Unread as e:
        out.append("  afk-pg: couldn't read (%s)" % e)
    try:
        out.append("  OpenBao: %s" % seal_status(ctx))
    except Exception as e:  # noqa: BLE001 - a read that fails is reported, never fatal
        out.append("  OpenBao: seal status unread (%s)" % str(e)[:200])
    if hub.get("door"):
        url = "https://%s/api/version" % hub["door"]
        try:
            with urllib.request.urlopen(url, timeout=10) as r:
                body = r.read(2000).decode("utf-8", "replace")
                commit = None
                try:
                    commit = json.loads(body).get("commit")
                except ValueError:
                    pass
                out.append("  door: %s answered %d%s" % (url, r.status, ", commit %s" % commit if commit else ""))
        except Exception as e:  # noqa: BLE001
            out.append("  door: %s didn't answer (%s)" % (url, str(e)[:200]))


def read_cell(c, now, out, held):
    ctx = c["context"]
    who = "own" if c["own"] else "by agreement %s of %s (%s)" % (c["agreement"]["document"], c["agreement"]["date"], c["agreement"]["client"])
    out.append("== cell %s (context %s, %s)" % (c["name"], ctx, who))
    read_nodes(ctx, out)
    namespaces = [c["namespace"]]
    try:
        namespaces += sorted(n["metadata"]["name"] for n in items(ctx, "namespaces", None, ["-l", "%s=%s" % (CELL_LABEL, c["name"])])
                             if n["metadata"]["name"] != c["namespace"])
    except Unread as e:
        out.append("  namespaces: couldn't list (%s)" % e)
    if c["quota"]:
        out.append("  values' clientQuota: " + ", ".join("%s %s" % kv for kv in sorted(c["quota"].items())))
    for ns in namespaces:
        read_namespace(ctx, ns, now, out)
        if ns.endswith("-sessions"):
            read_sandboxes(ctx, ns, held, out)


def foreign(item, allowed):
    """Whether a namespace or pod is labelled with a client neither own nor
    agreeing."""
    client = (item["metadata"].get("labels") or {}).get(CLIENT_LABEL)
    return bool(client) and client not in allowed


def shared_header(c):
    who = ["own clients %s" % (", ".join(c["clients"]) or "none")]
    who += ["%s by agreement %s of %s (%s)" % (a["clientId"], a["document"], a["date"], a["client"]) for a in c["agreements"]]
    return "== cell %s (context %s, shared: %s)" % (c["name"], c["context"], "; ".join(who))


def shared_namespaces(c, allowed, out):
    """(the namespaces the kit may read there, those labelled with the cell
    that triage sweeps), or None where they couldn't be listed."""
    try:
        every = items(c["context"], "namespaces")
    except Unread as e:
        out.append("  namespaces: couldn't list (%s)" % e)
        return None
    ours = [n["metadata"]["name"] for n in every if (n["metadata"].get("labels") or {}).get(CELL_LABEL) == c["name"]]
    unread = {n["metadata"]["name"] for n in every if foreign(n, allowed)} & set(ours)
    out.append("  namespaces of other clients left unread: %d" % len(unread))
    readable = {n["metadata"]["name"] for n in every} - unread
    return sorted(readable), sorted(set(ours) - unread - {c["namespace"]})


def shared_pods(c, allowed, out):
    """The pods of the cell's own namespace, (read, left out), and leaves the
    second out of every read after; None where they couldn't be read."""
    try:
        pods = items(c["context"], "pods", c["namespace"])
    except Unread as e:
        out.append("  %s: pods couldn't read (%s), so triage leaves the namespace unread" % (c["namespace"], e))
        return None
    left = sorted(p["metadata"]["name"] for p in pods if foreign(p, allowed))
    HIDDEN_PODS[(c["context"], c["namespace"])] = set(left)
    out.append("  pods of other clients in %s left out: %d" % (c["namespace"], len(left)))
    return sorted(p["metadata"]["name"] for p in pods if p["metadata"]["name"] not in left), left


def read_shared_cell(c, now, out, held):
    """A cell serving several clients (AFK-11320): nodes, the cell's own
    namespace less other clients' pods, and the namespaces of own and
    agreeing clients. Returns the context's entry for kit-reads.json, or None
    where its namespaces or pods couldn't be read whole."""
    allowed = set(c["clients"]) | {a["clientId"] for a in c["agreements"]}
    out.append(shared_header(c))
    if c["agreementMalformed"]:
        out.append("  an AGREEMENT_%s__<client> line doesn't read '<document id> <YYYY-MM-DD> <client>', so its client is unread" % c["name"].replace("-", "_"))
    read_nodes(c["context"], out)
    spaces = shared_namespaces(c, allowed, out)
    pods = shared_pods(c, allowed, out)
    for ns in ([c["namespace"]] if pods else []) + (spaces[1] if spaces else []):
        read_namespace(c["context"], ns, now, out)
        if ns.endswith("-sessions"):
            read_sandboxes(c["context"], ns, held, out)
    if None in (spaces, pods):
        return None
    return {"context": c["context"], "cell": c["name"], "namespace": c["namespace"], "namespaces": spaces[0], "pods": pods[1],
            "podsRead": pods[0], "map": c["mapDigest"], "readAt": now.strftime("%Y-%m-%dT%H:%M:%SZ")}


def write_reads(root, read, contexts):
    """breakglass/kit-reads.json: this run's entries for the shared cells'
    contexts it read, beside earlier entries for other contexts. A context
    read this run but not whole loses its entry, so the guard refuses its
    namespaced reads until triage reads it again."""
    path = os.path.join(root, "breakglass", READS_FILE)
    try:
        with open(path) as f:
            kept = [e for e in json.load(f).get("contexts", []) if e.get("context") not in contexts]
    except (OSError, ValueError, AttributeError):
        kept = []
    fd, tmp = tempfile.mkstemp(prefix=READS_FILE + ".", dir=os.path.dirname(path))
    with os.fdopen(fd, "w") as f:
        json.dump({"contexts": kept + read}, f, indent=2)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def read_cells(m, now, out, held):
    """Each cell of the hub the map lets the kit read, and kit-reads.json
    for the shared ones."""
    reads = []
    for c in m["cells"]:
        c["mapDigest"] = m["mapDigest"]
        if c["shared"]:
            reads.append(read_shared_cell(c, now, out, held))
        elif c["read"]:
            read_cell(c, now, out, held)
        else:
            out.append(skipped(c))
    write_shared(m, reads)


def write_shared(m, reads):
    shared = {c["context"] for c in m["cells"] if c["shared"]}
    if shared:
        write_reads(m["root"], [r for r in reads if r], shared)


def skipped(c):
    return "== cell %s: skipped, another client's cell with no agreement in breakglass/map.env%s" % (
        c["name"], " (its AGREEMENT line doesn't read as '<document id> <YYYY-MM-DD> <client>')" if c["agreementMalformed"] else "")


# ---------------------------------------------------------------- the store


class forward:
    """`kubectl port-forward` on a free local port, ended on leaving."""

    def __init__(self, ctx, ns, target, port):
        self.args = ["kubectl", "--context", ctx, "-n", ns, "port-forward", target, ":%d" % port]

    def __enter__(self):
        self.proc = subprocess.Popen(self.args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        deadline = time.time() + 20
        while time.time() < deadline:
            line = self.proc.stdout.readline()
            if not line:
                break
            m = re.search(r"127\.0\.0\.1:(\d+)", line)
            if m:
                return int(m.group(1))
        self.__exit__()
        raise Unread("the port-forward to %s didn't open" % self.args[6])

    def __exit__(self, *exc):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        return False


class Store:
    """afk-pg-ro as afk_history, the password in a mode-600 passfile alone.

    Each query opens a port-forward of its own and ends it once psql exits:
    a forward to a Service can die once the connection through it closes,
    which left every query after a sweep's first refused (AFK-6014). The
    passfile names port `*`, so it holds for whichever local port a forward
    takes."""

    def __init__(self, ctx, database, namespace="afk"):
        self.ctx, self.database, self.namespace = ctx, database, namespace
        self.dir = None

    def __enter__(self):
        try:
            raw = kubectl(self.ctx, ["-n", self.namespace, "get", "secret", HISTORY_SECRET, "-o", "jsonpath={.data.password}"], parse=False)
            secret = base64.b64decode(raw.strip()).decode()
            self.dir = tempfile.mkdtemp(prefix="afk-breakglass-")
            os.chmod(self.dir, 0o700)
            self.passfile = os.path.join(self.dir, "pgpass")
            fd = os.open(self.passfile, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            esc = secret.replace("\\", "\\\\").replace(":", "\\:")
            with os.fdopen(fd, "w") as f:
                f.write("127.0.0.1:*:%s:%s:%s\n" % (self.database, HISTORY_ROLE, esc))
            del secret, esc, raw
        except BaseException:
            self.__exit__()
            raise
        return self

    def query(self, sql):
        env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
        env.update({
            "PGPASSFILE": self.passfile,
            "PGOPTIONS": "-c default_transaction_read_only=on -c statement_timeout=20000",
            "PGCONNECT_TIMEOUT": "10",
            "PGSSLMODE": "prefer",
        })
        with forward(self.ctx, self.namespace, "svc/afk-pg-ro", 5432) as port:
            cmd = ["psql", "-X", "-q", "--csv", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-p", str(port),
                   "-U", HISTORY_ROLE, "-d", self.database, "-f", "-"]
            try:
                r = subprocess.run(cmd, input=sql, capture_output=True, text=True, env=env, timeout=60)
            except FileNotFoundError:
                raise Unread("psql isn't on PATH")
        if r.returncode != 0:
            raise Unread((r.stderr.strip().splitlines() or ["psql exit %d" % r.returncode])[0][:300])
        return list(csv.DictReader(io.StringIO(r.stdout)))

    def __exit__(self, *exc):
        if self.dir:
            shutil.rmtree(self.dir, ignore_errors=True)
            self.dir = None
        return False


def read_store(m, now, out, held):
    out.append("== the store (afk-pg-ro as %s)" % HISTORY_ROLE)
    try:
        with Store(m["hub"]["context"], m["hub"]["database"], m["hub"]["namespaces"][0]) as store:
            for r in store.query(Q_CELLS):
                state = "forgotten" if r["forgotten_at"] else ("paused" if r["paused_at"] else "on")
                # Against the store's clock, not the sweep's start: the store
                # is read minutes later, and an agent polling in between would
                # read as polling in the future (AFK-6015).
                out.append("  cell %s: %s, its agent polled %s" % (r["name"], state, ago(store_time(r["last_seen_at"]), store_time(r["store_now"]))))
            rows = store.query(Q_STARTS)
            out.append("  starts by cell and hour, last 24 h (cell_start events / error events / Dos whose start failed):")
            for r in rows:
                out.append("    %s %s: %s / %s / %s" % (r["cell"], r["hour"], r["starts"], r["errors"], r["do_start_failures"]))
            if not rows:
                out.append("    none")
            if held:
                ids = ",".join("'%s'" % h["session"] for h in held if UUID.match(h["session"]))
                status = {r["id"]: r["status"] for r in store.query(Q_SESSIONS.format(ids=ids))}
                ended = [h for h in held if status.get(h["session"]) in ("ended", "error")]
                out.append("  Sandboxes held Running for sessions that have ended: %d of %d Running" % (len(ended), len(held)))
                for h in ended:
                    out.append("    %s/%s: session %s %s" % (h["namespace"], h["sandbox"], h["session"], status[h["session"]]))
    except Unread as e:
        out.append("  couldn't read (%s)" % e)


# ---------------------------------------------------------------- main


def stop_on_signal(signum, _frame):
    raise SystemExit(128 + signum)


def main(argv=None):
    for s in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, stop_on_signal)
    ap = argparse.ArgumentParser(description="The laptop kit's read-only triage.")
    ap.add_argument("what", nargs="?", default="sweep", choices=["sweep", "map", "sql"])
    ap.add_argument("query", nargs="?")
    ap.add_argument("--root", help="the installation repo's root (found upward from here by default)")
    ap.add_argument("--hub", default="hub", help="the hub's directory in it (default: hub)")
    ap.add_argument("--hub-namespaces", help="the hub's namespaces, comma-separated, where they aren't afk and openbao (a test copy's)")
    a = ap.parse_args(argv)
    root = a.root or find_root(os.getcwd())
    if not root:
        print("No installation here: run from a directory inside one, or pass --root.", file=sys.stderr)
        return 2
    m = read_map(root, a.hub, a.hub_namespaces.split(",") if a.hub_namespaces else None)
    if a.what == "map":
        print(json.dumps(m, indent=2))
        return 0
    if a.what == "sql":
        if not a.query or WRITE_SQL.search(a.query):
            print("The kit runs only a query that reads.", file=sys.stderr)
            return 2
        with Store(m["hub"]["context"], m["hub"]["database"], m["hub"]["namespaces"][0]) as store:
            w = csv.writer(sys.stdout)
            rows = store.query(a.query)
            if rows:
                w.writerow(rows[0].keys())
            for r in rows:
                w.writerow(r.values())
        return 0
    now = datetime.now(timezone.utc)
    out = ["afk triage at %s UTC, installation %s" % (now.strftime("%Y-%m-%d %H:%M"), root)]
    held = []
    read_hub(m, now, out, held)
    read_cells(m, now, out, held)
    read_store(m, now, out, held)
    print("\n".join(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
