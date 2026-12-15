#!/usr/bin/env python3
#
# The cells' deliverer's read of what the state role hands out (AFK-8750),
# before a fence delivery binds `afk-sessions-kube-state` in the namespaces
# a cell's values name in `sessionsKube.stateReads`, and
# `afk-sessions-kube-gateway` in those of `gatewayReads` (AFK-10911): no
# session may be the first to read a spec that may carry a credential, so
# the deliverer, which makes the binding, reads it first.
#
#   state-read.py <kube context> <values.json> <role.json>
#   state-read.py names <values.json>     the namespaces it would read
#
# values.json is the cell's values as JSON, as a throwaway chart's
# `.Values | toJson` renders them (helm's `---` and `# Source` lines and
# all), role.json the
# ClusterRoles `afk-sessions-kube-state` and `afk-sessions-kube-gateway` as
# the delivery renders them, among others or in a List; a role is needed
# only where the values name a namespace for it. In each namespace named
# for a role, top level's and each explorer's for the state role, it gets
# every object of each namespaced kind that role lists,
# its `*` groups expanded from the cluster's own API resources, so a kind
# added to the role later is read too. A namespace not there is skipped, as
# the chart skips it. Each object is walked whole: every env `value`,
# command and arg, and annotation, wherever they sit (a pod, a template, a
# ControllerRevision's `data`), a last-applied-configuration read as the
# manifest it holds, and every string for a credential's shape.
#
# A finding prints the namespace, the object's kind and name, the field and
# the value's length, never any part of the value, and exits 1. Clean, it
# prints one line of counts. Nothing here reads a Secret or a ConfigMap: the
# role reads neither.
import json
import re
import subprocess
import sys

# What a credential looks like, wherever it sits. A prefixed shape starts at
# a word boundary or straight after a %XX byte, where `\b` finds none: a
# URL-encoded `Bearer%20<token>` (AFK-10080). The AWS key keeps its `\b`.
P = r"(?:\b|(?<=%[0-9A-Fa-f]{2}))"
SHAPES = [
    ("a private key", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
    ("a JWT", re.compile(r"eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+")),
    ("a GitHub token", re.compile(P + r"(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})")),
    ("an Anthropic key", re.compile(P + r"sk-ant-[A-Za-z0-9_-]{16,}")),
    ("an AWS access key", re.compile(r"\b(AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("an OpenBao token", re.compile(P + r"hv[sbr]\.[A-Za-z0-9_-]{20,}")),
    ("a GitLab token", re.compile(P + r"glpat-[A-Za-z0-9_-]{16,}")),
    ("a Slack token", re.compile(P + r"xox[abprs]-[A-Za-z0-9-]{10,}")),
    ("an afk gateway token", re.compile(P + r"afkgw[0-9]\.[A-Za-z0-9._-]{16,}")),
    ("an afk boot ticket", re.compile(P + r"afkboot\.[A-Za-z0-9._-]{16,}")),
]
# A name or flag that says its value is one. Not `auth`, which names
# AZURE_AUTHORITY_HOST.
NAMED = re.compile(r"token|secret|passw(or)?d|credential|api[-_]?key|access[-_]?key|private[-_]?key", re.I)
# Fields afk's own charts and the cluster-base bundle's fill with a Secret's
# (or its namespace's) name, never a credential, each entry exact: a change
# here waits on the Security lead. A literal under one passes only where it
# is a whole Kubernetes name (DNS-1123, at most 253 characters), and only
# once no credential's shape is in it (AFK-9188).
SECRET_NAMES = {
    # The agent's env: the wildcard certificate's Secret
    # (deploy/cell/chart/templates/agent.yaml, `wildcard.secret`).
    "CELL_WILDCARD_SECRET",
    # cert-manager's webhook: the Secret holding its own serving CA.
    "--dynamic-serving-ca-secret-name",
    # CloudNativePG's Barman Cloud plugin's Service: its TLS Secrets.
    "cnpg.io/pluginClientSecret",
    "cnpg.io/pluginServerSecret",
    # External Secrets' cert controller: the webhook's Secret and namespace.
    "--secret-name",
    "--secret-namespace",
}
# A Kubernetes object's name, whole: `\Z`, since `$` passes a trailing newline.
K8S_NAME = re.compile(r"^(?=.{1,253}\Z)[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*\Z")
# A literal under such a name that is no credential: a path (a Windows one
# too, as AZURE_CREDENTIAL_FILE in AKS's Windows CSI drivers), a URL, a
# $(VAR), a digest, a boolean or a number.
NOT_ONE = re.compile(
    r"^(|[/~.][^\s]*|[A-Za-z]:\\[^\s]*|[a-z][a-z0-9+.-]*://\S*|\$\([A-Za-z_][A-Za-z0-9_]*\)|(sha256|sha512|sha1):[0-9a-f]{32,}"
    r"|true|false|[0-9]+(\.[0-9]+)?(ms|s|m|h)?)$",
    re.I,
)
LAST_APPLIED = "kubectl.kubernetes.io/last-applied-configuration"


def kubectl(context, *args):
    r = subprocess.run(["kubectl", "--context", context, *args], capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit(f"the state reads' read: kubectl {' '.join(args)} failed: {r.stderr.strip()[-500:]}")
    return r.stdout


def cell_values(path):
    with open(path) as f:
        text = "".join(l for l in f if not l.startswith(("---", "#"))).strip()
    return json.loads(text) if text else {}


STATE = "afk-sessions-kube-state"
GATEWAY = "afk-sessions-kube-gateway"


def state_namespaces(values):
    named = list(values.get("stateReads") or [])
    for e in values.get("explorers") or []:
        named += e.get("stateReads") or []
    return sorted(set(named))


def namespaces(path):
    """Each role this reads for, with the namespaces the values bind it in."""
    values = cell_values(path).get("sessionsKube") or {}
    if not values.get("enabled"):
        return {}
    roles = {STATE: state_namespaces(values), GATEWAY: sorted(set(values.get("gatewayReads") or []))}
    return {role: names for role, names in roles.items() if names}


def objects_in(text):
    # One object, a List, or objects one after another, as `kubectl create
    # --dry-run=client -o json` prints several.
    out, i, d = [], 0, json.JSONDecoder()
    while True:
        while i < len(text) and text[i].isspace():
            i += 1
        if i == len(text):
            return out
        o, i = d.raw_decode(text, i)
        out += (o.get("items") or []) if o.get("kind") == "List" else [o]


def role_rules(text, name):
    for o in objects_in(text):
        if o.get("kind") == "ClusterRole" and o.get("metadata", {}).get("name") == name:
            return o.get("rules") or []
    sys.exit(f"the state reads' read: no ClusterRole {name} to read its kinds from")


def kinds(context, rules):
    out = set()
    for r in rules:
        if not {"list", "*"} & set(r.get("verbs") or []):
            continue
        for group in r.get("apiGroups") or []:
            for res in r.get("resources") or []:
                if res == "*":
                    listed = kubectl(context, "api-resources", "--namespaced=true", "--verbs=list", f"--api-group={group}", "-o", "name")
                    out.update(n for n in listed.split() if n)
                elif "/" not in res:
                    out.add(res if group == "" else f"{res}.{group}")
    return sorted(out)


def no_credential(name, value):
    """Whether a literal under this name, with no credential's shape in it, is no credential."""
    if name in SECRET_NAMES and K8S_NAME.match(value):
        return True
    return not NAMED.search(name) or NOT_ONE.match(value) is not None


class Read:
    def __init__(self):
        self.findings = []
        self.fields = 0

    def find(self, where, field, value, why):
        self.findings.append(f"{where} {field}: {why}, {len(value)} characters")

    def shape(self, where, field, value):
        for why, pattern in SHAPES:
            if pattern.search(value):
                self.find(where, field, value, f"holds {why}")
                return True
        return False

    def named(self, where, field, name, value):
        self.fields += 1
        if self.shape(where, field, value):
            return
        if not no_credential(name, value):
            self.find(where, field, value, f"a literal under {name}")

    def args(self, where, path, args):
        taken = set()
        for i, a in enumerate(args):
            if not isinstance(a, str) or i in taken:
                continue
            field = f"{path}[{i}]"
            m = re.match(r"^(--?[A-Za-z0-9_.-]+)=(.*)$", a, re.S)
            if m:
                self.named(where, field, m.group(1), m.group(2))
            elif a.startswith("-") and i + 1 < len(args) and isinstance(args[i + 1], str) and not args[i + 1].startswith("-"):
                # `--flag value`: the value is the next arg, read under the flag.
                self.fields += 1
                self.shape(where, field, a)
                self.named(where, f"{path}[{i + 1}]", a, args[i + 1])
                taken.add(i + 1)
            else:
                self.fields += 1
                self.shape(where, field, a)

    def walk(self, where, path, o):
        if isinstance(o, dict):
            for k, v in o.items():
                p = f"{path}.{k}" if path else k
                if k == "env" and isinstance(v, list):
                    for e in v:
                        if isinstance(e, dict) and isinstance(e.get("value"), str):
                            self.named(where, f"{p}[{e.get('name', '')}]", str(e.get("name", "")), e["value"])
                elif k in ("command", "args") and isinstance(v, list):
                    self.args(where, p, v)
                elif k == "annotations" and isinstance(v, dict):
                    for ak, av in v.items():
                        if not isinstance(av, str):
                            continue
                        if ak == LAST_APPLIED:
                            try:
                                held = json.loads(av)
                            except ValueError:
                                self.named(where, f"{p}[{ak}]", ak, av)
                                continue
                            self.walk(where, f"{p}[{ak}]", held)
                        else:
                            self.named(where, f"{p}[{ak}]", ak, av)
                else:
                    self.walk(where, p, v)
        elif isinstance(o, list):
            for i, v in enumerate(o):
                self.walk(where, f"{path}[{i}]", v)
        elif isinstance(o, str):
            self.shape(where, path, o)


def main():
    if sys.argv[1] == "names":
        print("\n".join(sorted({n for names in namespaces(sys.argv[2]).values() for n in names})))
        return
    context, values_file, role_file = sys.argv[1:4]
    roles = namespaces(values_file)
    if not roles:
        print("the state reads' read: the cell's values name no stateReads or gatewayReads")
        return
    with open(role_file) as f:
        text = f.read()
    for role, named in roles.items():
        read_role(context, role, role_rules(text, role), named)


def read_role(context, role, rules, named):
    there = {n.split("/", 1)[-1] for n in kubectl(context, "get", "namespaces", "-o", "name").split()}
    read, objects, skipped = Read(), 0, []
    listed = kinds(context, rules)
    if not listed:
        sys.exit(f"the state reads' read: {role} lists no kind to read")
    for ns in named:
        if ns not in there:
            skipped.append(ns)
            continue
        got = json.loads(kubectl(context, "get", ",".join(listed), "-n", ns, "-o", "json"))
        for o in got.get("items") or []:
            objects += 1
            where = f"{ns} {o.get('kind', '?')}/{o.get('metadata', {}).get('name', '?')}"
            read.walk(where, "", o)
    for line in read.findings:
        print(f"the state reads' read: {line}", file=sys.stderr)
    if read.findings:
        sys.exit(f"the state reads' read: {len(read.findings)} literal credential(s) where {role} would bind: not bound (AFK-8750)")
    read_in = ", ".join(n for n in named if n not in skipped) or "no namespace"
    absent = f" ({', '.join(skipped)} not there, so not bound)" if skipped else ""
    of = "" if role == STATE else f" of {role}"
    print(f"✓ the state reads' read{of}: {objects} objects of {len(listed)} kinds, {read.fields} literal fields, in {read_in}{absent}: no credential")


if __name__ == "__main__":
    main()
