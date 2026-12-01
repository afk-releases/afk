"""A stand-in cluster for cell-retire.test.ts (AFK-4994): kubectl and helm on one JSON world.

  cell-retire-cluster.py kubectl|helm <args…>

The world ($FAKE_WORLD) holds namespaces, objects, claims, volumes and
releases; each call is logged to $FAKE_LOG, and a delete or an uninstall
changes the world as the cluster would: a namespace takes what is in it, a
claim its volume (unless the volume is Retain, when it reads Released), a
release what it holds.

helm refuses a flag the real helm doesn't take, as helm HELM_VERSION does
(AFK-6596): a script's stubbed CLI otherwise proves its logic and not its
flags. FLAGS is read from that helm's `--help` for each subcommand served
here; cell-retire.test.ts holds HELM_VERSION to the helm in afk's hub image,
which the deliverer runs, so a helm bump means reading it again.
"""

import json
import os
import sys

WORLD = os.environ["FAKE_WORLD"]
LABEL = "afk.dev-squad.com/cell"
CLUSTER = {"Namespace": "namespaces", "ClusterRole": "clusterroles.rbac.authorization.k8s.io", "ValidatingAdmissionPolicy": "validatingadmissionpolicies.admissionregistration.k8s.io", "PriorityClass": "priorityclasses.scheduling.k8s.io", "PersistentVolume": "persistentvolumes"}
HELM_VERSION = "v4.3.1"
HELM_GLOBAL = {"--burst-limit", "--color", "--colour", "--content-cache", "--debug", "--help", "-h", "--kube-apiserver", "--kube-as-group", "--kube-as-user", "--kube-ca-file", "--kube-context", "--kube-insecure-skip-tls-verify", "--kube-tls-server-name", "--kube-token", "--kubeconfig", "--namespace", "-n", "--qps", "--registry-config", "--repository-cache", "--repository-config"}
FLAGS = {
    "status": {"--output", "-o", "--revision"},
    "get manifest": {"--revision"},
    "uninstall": {"--cascade", "--description", "--dry-run", "--ignore-not-found", "--keep-history", "--no-hooks", "--timeout", "--wait"},
    "list": {"--all-namespaces", "-A", "--date", "-d", "--deployed", "--failed", "--filter", "-f", "--max", "-m", "--no-headers", "--offset", "--output", "-o", "--pending", "--reverse", "-r", "--selector", "-l", "--short", "-q", "--superseded", "--time-format", "--uninstalled", "--uninstalling"},
}
# What each of list's state flags shows; with none, helm lists deployed and failed.
STATES = {"--deployed": {"deployed"}, "--failed": {"failed"}, "--pending": {"pending-install", "pending-upgrade", "pending-rollback"}, "--superseded": {"superseded"}, "--uninstalled": {"uninstalled"}, "--uninstalling": {"uninstalling"}}
NAMESPACED = {"Deployment": "deployments.apps", "PersistentVolumeClaim": "persistentvolumeclaims", "ConfigMap": "configmaps"}

with open(WORLD) as f:
    world = json.load(f)
with open(os.environ["FAKE_LOG"], "a") as f:
    f.write(" ".join(sys.argv[1:]) + "\n")


def save():
    with open(WORLD, "w") as f:
        json.dump(world, f)


def obj(o):
    meta = {"name": o["name"], "labels": o.get("labels", {})}
    if o.get("namespace"):
        meta["namespace"] = o["namespace"]
    return {"kind": o["kind"], "metadata": meta}


def items(xs):
    print(json.dumps({"items": xs}))


def every():
    out = [{"kind": "Namespace", "name": n, "labels": l} for n, l in world["namespaces"].items()]
    out += world["objects"]
    out += [{"kind": "PersistentVolumeClaim", "name": c["name"], "namespace": c["namespace"], "labels": c.get("labels", {})} for c in world["claims"]]
    return out


def drop_claim(ns, name):
    world["claims"] = [c for c in world["claims"] if (c["namespace"], c["name"]) != (ns, name)]
    for v in list(world["volumes"]):
        if (v["claim"]["namespace"], v["claim"]["name"]) == (ns, name):
            if v.get("retain"):
                v["phase"] = "Released"
            else:
                world["volumes"].remove(v)


def drop(kind, name, ns=None):
    if kind == "Namespace":
        world["namespaces"].pop(name, None)
        world["objects"] = [o for o in world["objects"] if o.get("namespace") != name]
        for c in [c for c in world["claims"] if c["namespace"] == name]:
            drop_claim(name, c["name"])
        world["releases"] = [r for r in world["releases"] if r["namespace"] != name]
    elif kind == "PersistentVolumeClaim":
        drop_claim(ns, name)
    else:
        world["objects"] = [o for o in world["objects"] if not (o["kind"] == kind and o["name"] == name and o.get("namespace") == ns)]


def kubectl(args):
    ns = None
    rest = []
    i = 0
    while i < len(args):
        if args[i] in ("--context", "-n"):
            if args[i] == "-n":
                ns = args[i + 1]
            i += 2
            continue
        rest.append(args[i])
        i += 1
    if rest[:1] == ["api-resources"]:
        if "--namespaced=false" in rest:
            for kind, res in CLUSTER.items():
                print(f"{res.split('.')[0]}  {res.split('.', 1)[1] if '.' in res else 'v1'}  false  {kind}")
        else:
            print("\n".join(list(CLUSTER.values()) + list(NAMESPACED.values()) + ["events", "events.events.k8s.io"]))
        return 0
    if rest[:1] == ["get"]:
        what = rest[1]
        if what == "configmap" and rest[2] == "afk-delivered":
            return 0 if ns in world.get("delivered", []) else 1
        if what == "namespaces":
            return items([obj({"kind": "Namespace", "name": n, "labels": l}) for n, l in world["namespaces"].items()])
        if what == "pvc":
            return items([{"metadata": {"name": c["name"], "namespace": c["namespace"]}, "spec": {"resources": {"requests": {"storage": c["size"]}}}} for c in world["claims"]])
        if what == "pv":
            return items([{"metadata": {"name": v["name"]}, "spec": {"claimRef": v["claim"]}, "status": {"phase": v.get("phase", "Bound")}} for v in world["volumes"]])
        if "-l" in rest:
            key, value = rest[rest.index("-l") + 1].split("=")
            assert "events" not in what.split(","), "events are never listed"
            assert any(a.startswith("jsonpath=") for a in rest), "labelled objects are read by kind, namespace and name alone"
            for o in every():
                if o.get("labels", {}).get(key) == value:
                    print(f"{o['kind']}\t{o.get('namespace', '')}\t{o['name']}")
            return 0
        return 1
    if rest[:1] == ["delete"]:
        kind, name = rest[1].split("/", 1)
        drop(kind, name, ns)
        save()
        return 0
    return 0


def manifest(release):
    docs = []
    for o in release["holds"]:
        labels = "".join(f"\n    {k}: {v}" for k, v in o.get("labels", {}).items())
        ns = f"\n  namespace: {o['namespace']}" if o.get("namespace") else ""
        docs.append(f"---\n# Source: afk-cell/templates/x.yaml\napiVersion: v1\nkind: {o['kind']}\nmetadata:\n  name: {o['name']}{ns}\n  labels:{labels}\nspec: {{}}\n")
    return "".join(docs)


def helm(args):
    flags = [a for a in args if a.startswith("-")]
    args = [a for i, a in enumerate(args) if a != "--kube-context" and (i == 0 or args[i - 1] != "--kube-context")]
    sub = "get manifest" if args[:2] == ["get", "manifest"] else args[0] if args else ""
    if sub not in FLAGS:
        print(f"the stand-in helm serves {', '.join(FLAGS)}, not {sub!r}", file=sys.stderr)
        return 1
    for a in flags:
        if a.split("=")[0] not in HELM_GLOBAL | FLAGS[sub]:
            print(f"Error: unknown flag: {a.split('=')[0]}", file=sys.stderr)
            return 1
    ns = args[args.index("--namespace") + 1] if "--namespace" in args else None
    name = args[2] if args[:2] == ["get", "manifest"] else args[1] if len(args) > 1 else None
    r = next((r for r in world["releases"] if r["name"] == name and r["namespace"] == ns), None)
    if args[0] == "status":
        return 0 if r else 1
    if args[:2] == ["get", "manifest"]:
        print(manifest(r), end="")
        return 0
    if args[0] == "uninstall":
        if r:
            for o in r["holds"]:
                drop(o["kind"], o["name"], o.get("namespace") or (ns if o["kind"] not in CLUSTER else None))
            world["releases"].remove(r)
            save()
        return 0
    if args[0] == "list":
        shown = set().union(*(STATES[a] for a in args if a in STATES)) or {"deployed", "failed"}
        print(json.dumps([{"name": r["name"], "namespace": r["namespace"], "status": r.get("status", "deployed")} for r in world["releases"]
                          if r.get("status", "deployed") in shown and ("--all-namespaces" in args or r["namespace"] == ns)]))
        return 0
    return 0


sys.exit(kubectl(sys.argv[2:]) if sys.argv[1] == "kubectl" else helm(sys.argv[2:]))
