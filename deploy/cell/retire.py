"""A retired cell's removals and its retirement check (AFK-4994), for install.sh.

  retire.py plan  <cell> <namespace> <work> <chart>   prints `<namespace|-> <Kind/name> <why>` a line, in apply's order
  retire.py check <cell> <namespace> <work>           exits 1 naming what is left of the cell
  retire.py volumes <cell> <namespace> <work>         prints each volume still naming a claim the delivery removed
  retire.py down <cell> <namespace> <work>            prints what the cell's agent made that a take-down removes (AFK-6717)

<work> holds what install.sh read of the cluster: namespaces.json, claims.json,
labelled.tsv (every object carrying the cell's label: kind, namespace and name), cluster-kinds.txt
(`kubectl api-resources --namespaced=false --no-headers`), release-<name>.yaml
for each of the cell's releases that exists (`helm get manifest`),
releases.json (`helm list` in the cell's namespace, with every state flag) and volumes.json.
<chart> is the afk-cell chart, whose admission policy and values name the
namespaces kept from cells.

What goes is picked by the cell's label (afk.dev-squad.com/cell) and, for a
cluster-scoped object other than a namespace, the afk-cell-<cell>- prefix
too, never by kind. Anything that breaks that, or would reach the hub's,
refuses the whole run: plan exits 2 with each reason on stderr.
"""

import json
import os
import re
import sys

LABEL = "afk.dev-squad.com/cell"
RELEASES = ("afk-cell", "afk-cell-fence")
# What another cell in the cluster needs, whatever its labels (AFK-4994).
NEVER = {"afk-deliver-cell", "afk-sessions-kube"}


def read_json(work, name):
    path = os.path.join(work, name)
    if not os.path.exists(path):
        return {"items": []}
    with open(path) as f:
        text = f.read().strip()
    return json.loads(text) if text else {"items": []}


def labelled_objects(work):
    """Kind, namespace (empty where cluster-scoped) and name of each object carrying the cell's label."""
    with open(os.path.join(work, "labelled.tsv")) as f:
        return [tuple(line.rstrip("\n").split("\t")) for line in f if line.strip()]


def kept(chart):
    """The namespaces the fence's admission policy keeps from cells, and the values' closed ones."""
    names = set(NEVER)
    with open(os.path.join(chart, "templates", "admission.yaml")) as f:
        m = re.search(r"- name: protected\s+expression: >-\s+\[(.*?)\]", f.read(), re.S)
    if not m:
        raise SystemExit("retire.py: the chart's admission policy names no protected namespaces")
    names |= set(re.findall(r'"([^"]+)"', m.group(1)))
    with open(os.path.join(chart, "values.yaml")) as f:
        m = re.search(r"^  closed: \[(.*?)\]", f.read(), re.S | re.M)
    if m:
        names |= {n.strip() for n in m.group(1).split(",") if n.strip()}
    return names


def labelled_for(obj, cell):
    return ((obj.get("metadata") or {}).get("labels") or {}).get(LABEL) == cell


def manifest_objects(text, namespace):
    """Kind, name, namespace and whether it carries the label line, of each object a release's manifest holds."""
    out = []
    for doc in re.split(r"^---\s*$", text, flags=re.M):
        kind = re.search(r"^kind: *(\S+)", doc, re.M)
        meta = re.search(r"^metadata:\s*\n((?:[ \t]+.*\n?|\s*\n)*)", doc, re.M)
        if not kind or not meta:
            continue
        name = re.search(r"^  name: *['\"]?([^'\"\s]+)", meta.group(1), re.M)
        ns = re.search(r"^  namespace: *['\"]?([^'\"\s]+)", meta.group(1), re.M)
        out.append({"kind": kind.group(1), "name": name.group(1) if name else "", "namespace": ns.group(1) if ns else namespace, "text": meta.group(1)})
    return out


def plan(cell, namespace, work, chart):
    prefix = f"afk-cell-{cell}-"
    keep = kept(chart)
    refusals = []
    cell_ns = sorted(n["metadata"]["name"] for n in read_json(work, "namespaces.json")["items"] if labelled_for(n, cell))
    for n in cell_ns:
        if n in keep:
            refusals.append(f"namespace {n} carries the cell's label, but the fence's admission policy keeps it from cells")
    if namespace in keep or namespace in NEVER:
        refusals.append(f"the cell's own namespace {namespace} is one the fence keeps from cells")
    claims = {}
    for c in read_json(work, "claims.json")["items"]:
        meta = c["metadata"]
        if meta.get("namespace") in cell_ns:
            size = ((c.get("spec") or {}).get("resources") or {}).get("requests", {}).get("storage", "")
            claims.setdefault(meta["namespace"], []).append((meta["name"], size))
    with open(os.path.join(work, "cluster-kinds.txt")) as f:
        cluster_kinds = {line.split()[-1] for line in f if line.strip()}

    # Every labelled object outside the cell's namespaces: a cluster-scoped
    # one named for the cell goes; anything else refuses.
    loose = []
    for kind, ns, name in labelled_objects(work):
        if kind == "Namespace" or ns in cell_ns:
            continue
        what = f"{kind}/{name}"
        if ns:
            refusals.append(f"{what} in {ns} carries the cell's label, but its namespace doesn't")
        elif not name.startswith(prefix) or name in NEVER:
            refusals.append(f"{what} carries the cell's label, but isn't named {prefix}…")
        else:
            loose.append(what)

    # What each release holds goes with its uninstall: refused where that reaches past the cell.
    held = {}
    for r in RELEASES:
        path = os.path.join(work, f"release-{r}.yaml")
        if not os.path.exists(path):
            continue
        with open(path) as f:
            objects = manifest_objects(f.read(), namespace)
        held[r] = []
        for o in objects:
            what = f"{o['kind']}/{o['name']}"
            labelled = re.search(rf"^\s+{re.escape(LABEL)}: *['\"]?{re.escape(cell)}['\"]?\s*$", o["text"], re.M)
            if o["kind"] == "Namespace":
                if o["name"] not in cell_ns:
                    refusals.append(f"release {r} holds namespace {o['name']}, which doesn't carry the cell's label")
            elif o["kind"] in cluster_kinds:
                if not labelled or not o["name"].startswith(prefix) or o["name"] in NEVER:
                    refusals.append(f"release {r} holds {what}, which isn't labelled and named for the cell")
                else:
                    held[r].append(what)
            elif o["namespace"] not in cell_ns and o["namespace"] != namespace:
                refusals.append(f"release {r} holds {what} in {o['namespace']}, a namespace not the cell's")
    if refusals:
        for why in refusals:
            print(f"Refused: {why} (AFK-4994)", file=sys.stderr)
        sys.exit(2)

    lines = []

    def release(r, why):
        if r in held:
            lines.append((namespace, f"Release/{r}", why))
            lines.extend(("-", what, f"{r}'s, gone with its uninstall") for what in held[r])

    def namespace_and_claims(ns, why):
        for name, size in sorted(claims.get(ns, [])):
            lines.append((ns, f"PersistentVolumeClaim/{name}", f"{size} claim, its volume deleted with it".strip()))
        lines.append(("-", f"Namespace/{ns}", why))

    # The order (AFK-4994): no agent runs once its fence is gone.
    release("afk-cell", "the cell's agent, gateway, DNS, BuildKit and Zot, first, so no agent runs unfenced")
    for ns in cell_ns:
        if ns != namespace:
            namespace_and_claims(ns, "a namespace of the cell's, and everything in it")
    release("afk-cell-fence", "the cell's fence: its RBAC and admission policies")
    if namespace in cell_ns:
        namespace_and_claims(namespace, "the cell's own namespace, and everything in it")
    named = {what for _, what, _ in lines}
    lines.extend(("-", what, "carries the cell's label and name") for what in sorted(loose) if what not in named)
    for ns, what, why in lines:
        print(f"{ns} {what} {why}")


# What a take-down removes of the agent's (AFK-6717), in this order: a warm
# pool and a claim before the Sandboxes they hold, the Sandboxes before their
# disks' claims, and the fenced BuildKit's Deployment before its claim.
SESSIONS_KINDS = ("SandboxWarmPool", "SandboxClaim", "Sandbox", "SandboxTemplate", "PersistentVolumeClaim")
BUILDKIT_KINDS = ("Deployment", "Service", "NetworkPolicy", "PersistentVolumeClaim")
AGENT = "afk-cell-agent"


def helm_owned(obj):
    meta = obj.get("metadata") or {}
    return (meta.get("labels") or {}).get("app.kubernetes.io/managed-by") == "Helm" \
        or "meta.helm.sh/release-name" in (meta.get("annotations") or {})


def down(cell, namespace, work):
    """What the cell's agent made, which neither release holds, so a take-down's releases leave it (AFK-6717).

    work holds namespaces.json and down-objects.json (the sandbox kinds and
    claims in each sessions namespace, and the Deployments, Services,
    NetworkPolicies and claims in the cell's own). Everything in a sessions
    namespace the agent made for the cell is the agent's; in the cell's own
    namespace, only what carries the agent's managed-by label as the fenced
    BuildKit. Nothing with Helm's marks is ever named.
    """
    sessions = sorted(
        n["metadata"]["name"] for n in read_json(work, "namespaces.json")["items"]
        if labelled_for(n, cell)
        and (n["metadata"].get("labels") or {}).get("afk.dev-squad.com/purpose") == "sessions"
        and (n["metadata"].get("labels") or {}).get("app.kubernetes.io/managed-by") == AGENT
    )
    found = {}
    for o in read_json(work, "down-objects.json")["items"]:
        meta = o.get("metadata") or {}
        ns, kind, labels = meta.get("namespace"), o.get("kind"), meta.get("labels") or {}
        if helm_owned(o):
            continue
        if ns in sessions and kind in SESSIONS_KINDS:
            pass
        elif ns == namespace and kind in BUILDKIT_KINDS and labels.get("app.kubernetes.io/managed-by") == AGENT \
                and labels.get(LABEL) == cell and labels.get("app") == "buildkit-fenced":
            pass
        else:
            continue
        found.setdefault((ns, kind), []).append(o)
    lines = []
    for ns, kinds in [(s, SESSIONS_KINDS) for s in sessions] + [(namespace, BUILDKIT_KINDS)]:
        for kind in kinds:
            for o in sorted(found.get((ns, kind), []), key=lambda o: o["metadata"]["name"]):
                if kind == "PersistentVolumeClaim":
                    size = ((o.get("spec") or {}).get("resources") or {}).get("requests", {}).get("storage", "")
                    why = f"{size} claim, its volume deleted with it".strip()
                elif ns == namespace:
                    why = "the fenced BuildKit the cell's agent made"
                else:
                    why = "the cell's agent made it, and no release holds it"
                lines.append((ns, f"{kind}/{o['metadata']['name']}", why))
    for ns, what, why in lines:
        print(f"{ns} {what} {why}")


def pinned_claims():
    """The claims the judged delivery removed (AFK_DELIVERY_REMOVES)."""
    claims = set()
    for line in os.environ.get("AFK_DELIVERY_REMOVES", "").splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[1].startswith("PersistentVolumeClaim/"):
            claims.add((parts[0], parts[1].split("/", 1)[1]))
    return claims


def volumes(namespace, work, own=True):
    """Each volume naming one of the cell's claims: those the delivery removed, and with `own` any in the cell's own namespace."""
    claims = pinned_claims()
    left = []
    for v in read_json(work, "volumes.json")["items"]:
        ref = (v.get("spec") or {}).get("claimRef") or {}
        if (ref.get("namespace"), ref.get("name")) in claims or (own and ref.get("namespace") == namespace):
            left.append(f"{v['metadata']['name']} ({(v.get('status') or {}).get('phase', '?')}, claim {ref.get('namespace')}/{ref.get('name')})")
    return left


def check(cell, namespace, work):
    failed = []
    for kind, ns, name in labelled_objects(work):
        failed.append(f"{kind}/{name}{' in ' + ns if ns else ''} still carries the cell's label")
    for r in json.loads(open(os.path.join(work, "releases.json")).read() or "[]"):
        if r.get("name") in RELEASES and r.get("namespace") == namespace:
            failed.append(f"release {r['name']} in {namespace} still exists ({r.get('status', '?')})")
    failed += [f"volume {v} still names one of the cell's claims" for v in volumes(namespace, work)]
    if failed:
        for why in failed:
            print(f"✗ {why}")
        sys.exit(1)
    print(f"✓ nothing carries the cell {cell}'s label, neither of its releases exists, and no volume names one of its claims")


if __name__ == "__main__":
    mode, cell, namespace, work = sys.argv[1:5]
    if mode == "plan":
        plan(cell, namespace, work, sys.argv[5])
    elif mode == "check":
        check(cell, namespace, work)
    elif mode == "down":
        down(cell, namespace, work)
    elif mode == "volumes":
        # Apply waits only on the claims it removed.
        print("\n".join(volumes(namespace, work, own=False)))
    else:
        raise SystemExit(f"retire.py: no mode {mode}")
