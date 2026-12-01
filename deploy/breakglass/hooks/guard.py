#!/usr/bin/env python3
"""The laptop kit's PreToolUse hook (AFK-4412): what the kit refuses, read
from the command itself, so a wording the settings' patterns miss still
meets it.

Claude Code hands it the tool call as JSON on stdin. For a Bash call it
splits the command into each program it runs (through pipes, `;`, `&&`,
`$(...)`, `sh -c '...'`, a script it runs and leading `env`, `sudo` or
`VAR=` words) and judges each:

- **deny** what the Security standard's break-glass bullet and the Ops
  policy's laptop-kit line refuse: deleting a namespace, a volume claim or
  data; `helm uninstall`; any Terraform apply or destroy; a restore; scaling a
  store to zero; any write to afk-pg or OpenBao; `kubectl exec`, `attach`,
  `cp` or `debug`; reading a Secret's values. Deleting or restoring over
  production stays the person's own command, outside the kit.
- **ask** every other write, and a store query of the person's own, so each
  is a yes at the prompt even where a setting would allow it.
- otherwise nothing: the settings decide, and allow the reads triage needs.

On an installation whose map names a shared cell (`CLIENTS_<cell>` in
`breakglass/map.env`, AFK-11320), it also resolves each kubectl and helm
command's context and namespace, never from `--context` alone: the context
is `--context` (helm's `--kube-context`) or the current context of the
kubeconfig in effect, read by `kubectl config view -o json` as kubectl merges
it; the namespace is `-n` or the context's own, or `default`, each flag read
as kubectl's pflag reads it (`-nX`, `-Aw`, the last of a repeated flag). A
context whose name or cluster server is a shared cell's is that cell's, and there it denies
what `breakglass/kit-reads.json` (written by triage) doesn't let the kit read:
`-A`, a namespace off the list, `kubectl proxy`, `cluster-info dump`, a raw
path it can't place, and for a pod of another client in the cell's own
namespace (or one made since triage read it) its logs, `describe`,
`port-forward` and every form of output that prints its fields. It fails
closed: where the file has no entry for the context, or one stamped with
another map, where the kubeconfig can't be read, or where `-s`, `--server`,
`--token`, `--cluster` or `--user` stands beside the command, it denies. A
command that sets, exports, unsets or sources before a kubectl or helm, or
fetches a cluster's credentials beside one, is denied, since the guard judged
the kubeconfig the command started with. Changing the current context is
denied on every installation.

Run as `guard.py --judge '<command>' ['<command>' ...]` it prints each
verdict on a line of its own, naming the command, for tests: one process
judges many, under one environment and one reading of the kit's files.
Claude Code's own call, on stdin, is always one command a process.
"""

import glob
import hashlib
import json
import os
import posixpath
import re
import shlex
import shutil
import subprocess
import sys
import urllib.parse
from collections import namedtuple

WRAPPERS = {"env", "sudo", "doas", "time", "nice", "nohup", "command", "exec", "builtin", "xargs", "watch", "timeout", "stdbuf", "caffeinate"}
SHELLS = {"sh", "bash", "zsh", "dash", "ksh", "fish", "source", "."}
INTERPRETERS = {"python", "python3", "node", "perl", "ruby", "deno", "bun"}
# Flags that take a value, so the value isn't read as a verb or a resource.
KUBE_VALUED = {"-n", "--namespace", "--context", "--kubeconfig", "--cluster", "--user", "-s", "--server", "--token",
               "--as", "--as-group", "--as-uid", "-l", "--selector", "-o", "--output", "--field-selector", "-f",
               "--filename", "-c", "--container", "-p", "--patch", "--type", "--request-timeout", "--replicas",
               "--timeout", "--template", "-k", "--kustomize", "--image", "--grace-period", "--cascade",
               "--subresource", "--sort-by", "--chunk-size", "--current-replicas", "--resource-version", "--raw",
               "--overwrite", "--profile", "--target"}
READ_VERBS = {"get", "describe", "top", "logs", "events", "explain", "api-resources", "api-versions", "version",
              "auth", "cluster-info", "wait", "diff", "completion", "plugin", "kustomize", "options", "config"}
WRITE_VERBS = {"apply", "create", "replace", "patch", "edit", "label", "annotate", "set", "scale", "autoscale",
               "rollout", "delete", "drain", "cordon", "uncordon", "taint", "expose", "run", "certificate"}
# What deleting deletes data or a volume, by every name kubectl takes for it.
DATA_KINDS = {
    "namespace": "a namespace", "namespaces": "a namespace", "ns": "a namespace",
    "persistentvolumeclaim": "a volume claim", "persistentvolumeclaims": "a volume claim", "pvc": "a volume claim",
    "persistentvolume": "a volume", "persistentvolumes": "a volume", "pv": "a volume",
    "volumesnapshot": "a volume snapshot", "volumesnapshots": "a volume snapshot",
    "statefulset": "a store's StatefulSet", "statefulsets": "a store's StatefulSet", "sts": "a store's StatefulSet",
    "cluster": "a Postgres cluster", "clusters": "a Postgres cluster",
    "backup": "a backup", "backups": "a backup", "scheduledbackup": "a backup schedule", "scheduledbackups": "a backup schedule",
    "objectstore": "a backup store", "objectstores": "a backup store",
    "sandbox": "a session's Sandbox (with its disk)", "sandboxes": "a session's Sandbox (with its disk)",
    # Deleting a kind's definition deletes every object of that kind with it.
    "customresourcedefinition": "a resource definition (and every object of its kind)",
    "customresourcedefinitions": "a resource definition (and every object of its kind)",
    "crd": "a resource definition (and every object of its kind)", "crds": "a resource definition (and every object of its kind)",
}
STORE_NAME = re.compile(r"(^|[-_/.])(afk-pg|pg|postgres|postgresql|openbao|bao|vault|zot)([-_/.]|$)")
CNPG_KINDS = {"cluster", "clusters", "backup", "backups", "scheduledbackup", "scheduledbackups", "pooler", "poolers", "database", "databases"}
WRITE_SQL = re.compile(
    r"\b(insert|update|delete|drop|alter|truncate|create|grant|revoke|copy|vacuum|call|do|merge|reindex|cluster|refresh|lock|comment|set\s+role|set\s+session|reset|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|lo_\w+|dblink\w*)\b",
    re.I,
)

DENY, ASK = "deny", "ask"

KUBE_PROGS = {"kubectl", "oc", "kubecolor"}
KUBE_NAMES = KUBE_PROGS | {"helm"}
HELM_VALUED = {"-n", "--namespace", "--kube-context", "--kubeconfig", "-o", "--output", "-f", "--values", "--version", "--set"}
READS_FILE = "kit-reads.json"
# Verbs that read no namespace, judged without a context.
LOCAL_VERBS = {"version", "api-resources", "api-versions", "explain", "completion", "plugin", "options", "kustomize", "config"}
HELM_LOCAL = {"version", "env", "repo", "search", "template", "lint", "show", "inspect", "dependency", "dep", "completion", "plugin",
              "create", "package", "verify", "help"}
# Changing which context or cluster a later command runs on.
CONFIG_SWITCHES = {"use-context", "use", "set-context", "rename-context", "set-cluster", "set-credentials", "set", "unset"}
# Kinds whose objects are pods or make them, judged by triage's pod lists.
POD_KINDS = {"pod", "pods", "po", "deployment", "deployments", "deploy", "replicaset", "replicasets", "rs", "statefulset",
             "statefulsets", "sts", "daemonset", "daemonsets", "ds", "job", "jobs", "cronjob", "cronjobs", "cj", "service",
             "services", "svc", "all"}
OUTPUT_VERBS = {"get", "top", "events", "wait"}
# The `-o` forms that list, as against those that print an object's fields.
LISTINGS = {"", "wide", "name"}
OVERRIDES = {"-s", "--server", "--token", "--cluster", "--user", "--kube-apiserver", "--kube-token"}
KUBE_VARS = {"KUBECONFIG", "HOME"}
EXPORTERS = {"export", "unset", "declare", "typeset", "set", "local", "readonly"}
# How pflag reads kubectl's and helm's flags on a shared cell's context: the
# shorthands that take a value, the long flags that do, and each long alias
# named by its shorthand, so `-nX`, `-Aw`, `--namespace=X` and a repeated
# flag all read as kubectl reads them.
KUBE_SHORT_VALUED = set("nolfcpskLv")
# In `kubectl logs`, -f is --follow and -p --previous, both booleans.
LOGS_SHORT_VALUED = KUBE_SHORT_VALUED - set("fp")
# The flags kubectl's and helm's roots know as booleans, which take no word
# as cobra looks for the verb.
KUBE_ROOT_BOOLS = {"-h", "--help", "--insecure-skip-tls-verify", "--match-server-version", "--warnings-as-errors", "--disable-compression"}
HELM_ROOT_BOOLS = {"-h", "--help", "--debug", "--kube-insecure-skip-tls-verify"}
PORT_SPEC = re.compile(r"^:?[0-9]+(:[0-9]+)?$")
HELM_SHORT_VALUED = set("nofm")
SHARED_VALUED = (KUBE_VALUED - {"--overwrite"}) | HELM_VALUED | {"-L", "-v", "--label-columns", "--for", "--tail", "--since", "--since-time", "--limit-bytes",
                                             "--max-log-requests", "--address", "--pod-running-timeout", "--kube-apiserver", "--kube-token",
                                             "--kube-as-user", "--kube-as-group", "--kube-ca-file", "--repo", "--max", "--offset", "--filter"}
# Marks a reading where a flag took a word that is itself a flag as its value,
# which the guard can't place, so it refuses.
UNPLACED = "--?unplaced"
LONG_ALIASES = {"--namespace": "-n", "--output": "-o", "--selector": "-l", "--label-columns": "-L", "--all-namespaces": "-A",
                "--server": "-s", "--filename": "-f", "--container": "-c", "--kustomize": "-k"}
FETCH_CREDENTIALS = [("az", "aks", "get-credentials"), ("aws", "eks", "update-kubeconfig"), ("gcloud", "container", "get-credentials")]


def kind_of(resource):
    """`secret`, from `secrets.v1`, `secret/x` or `clusters.postgresql.cnpg.io`."""
    r = resource.lower().split("/")[0]
    return r.split(".")[0], r


def split_commands(command, depth=0):
    """Each program the command runs, as its words."""
    if depth > 4:
        return [["(too deep)"]]
    text = command.replace("\r", "\n").replace("\n", " ; ").replace("`", " ; ").replace("$(", " ; ( ")
    lex = shlex.shlex(text, posix=True, punctuation_chars=";&|()<>")
    lex.whitespace_split = True
    lex.commenters = ""
    tokens = list(lex)
    runs, cur = [], []
    for t in tokens:
        if t and all(ch in ";&|()<>" for ch in t):
            if cur:
                runs.append(cur)
            cur = []
        else:
            cur.append(t)
    if cur:
        runs.append(cur)
    out = []
    for words in runs:
        out.append(words)
        # A quoted word that is itself a command (sh -c '...', eval "...").
        for w in words[1:]:
            if re.search(r"\s", w) and re.search(r"[A-Za-z]", w):
                out.extend(split_commands(w, depth + 1))
    return out


def unwrap(words):
    """Past `VAR=` words and wrappers: the assignments as (name, value), and
    the program's words."""
    assigns = []
    i = 0
    while i < len(words):
        w = words[i]
        if re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", w):
            assigns.append(tuple(w.split("=", 1)))
            i += 1
        elif os.path.basename(w) in WRAPPERS:
            i = skip_wrapper(words, i + 1, os.path.basename(w) == "env", assigns)
        else:
            break
    return assigns, words[i:]


def positional(args, valued=KUBE_VALUED):
    out, i = [], 0
    while i < len(args):
        a = args[i]
        if a.startswith("--") and "=" in a:
            i += 1
        elif a in valued:
            i += 2
        elif a.startswith("-") and a != "-":
            i += 1
        else:
            out.append(a)
            i += 1
    return out


def flag_value(args, *names):
    for i, a in enumerate(args):
        for n in names:
            if a == n and i + 1 < len(args):
                return args[i + 1]
            if a.startswith(n + "="):
                return a.split("=", 1)[1]
    return None


def judge_kubectl(args, plugin=None):
    words = positional(args)
    ns = flag_value(args, "-n", "--namespace") or ""
    if plugin == "cnpg" or (words[:1] == ["cnpg"]):
        sub = words[1] if words[:1] == ["cnpg"] else (words[0] if words else "")
        if sub in ("status", "report", "logs", "version", "certificate"):
            return None
        if sub in ("restore", "backup", "destroy", "hibernate", "fencing", "promote", "maintenance", "psql", "pgbench", "fio"):
            return DENY, "`kubectl cnpg %s` writes to afk-pg or restores it, which the kit refuses." % sub
        return ASK, "`kubectl cnpg %s` may change afk-pg: say yes only if you mean it." % sub
    if not words:
        return None
    verb = words[0]
    rest = words[1:]
    if verb in ("exec", "attach", "cp", "debug"):
        return DENY, "The kit never runs `kubectl %s`: it reads a cluster's state, never inside a pod." % verb
    if verb == "port-forward":
        target = " ".join(rest).lower()
        if ns in ("openbao",) or STORE_NAME.search(target):
            return DENY, "The kit reads afk-pg and OpenBao through its own fixed reads; a port-forward of your own to a store is refused."
        return ASK, "A port-forward opens the cluster to this machine."
    if verb == "proxy":
        return ASK, "`kubectl proxy` opens the cluster's API to this machine."
    if verb == "create" and rest[:1] == ["token"]:
        return DENY, "Minting a token would put a credential in the transcript."
    if verb == "config":
        if "view" in rest and ("--raw" in args or "--flatten" in args):
            return DENY, "`kubectl config view --raw` prints credentials into the transcript."
        if rest[:1] in (["get-contexts"], ["current-context"], ["view"], ["get-clusters"]):
            return None
        return judge_config_write(rest)
    raw = flag_value(args, "--raw")
    if raw and "/secrets" in raw:
        return DENY, "Reading a Secret's values is refused: the kit reads only the history role's password, by its own pipe."
    kinds = []
    for r in rest[:1] if rest else []:
        kinds += [kind_of(x) for x in r.split(",")]
    for r in rest:
        if "/" in r:
            kinds.append(kind_of(r))
    if verb in ("get", "edit", "view-secret"):
        if any(k in ("secret", "secrets") for k, _ in kinds) or verb == "view-secret" or "secret" in (flag_value(args, "-o", "--output") or ""):
            return DENY, "Reading a Secret's values is refused: the kit reads only the history role's password, by its own pipe."
    if verb in READ_VERBS and verb != "config":
        if verb == "auth" and rest[:1] not in (["can-i"], ["whoami"]):
            return ASK, "That changes who can do what."
        return None
    # Everything else writes.
    cnpg = any(k in CNPG_KINDS or "cnpg" in full for k, full in kinds)
    store_target = any(STORE_NAME.search(x.lower()) for x in rest)
    if ns == "openbao" or cnpg and verb != "delete" or (ns == "afk" and store_target and verb not in ("delete", "scale")):
        return DENY, "Any write to afk-pg or OpenBao is refused."
    if verb == "delete":
        if "--all" in args or "-A" in args or "--all-namespaces" in args:
            return DENY, "Deleting in bulk is refused: name what you delete."
        for k, _ in kinds:
            if k in DATA_KINDS:
                return DENY, "Deleting %s is refused: deleting data or volumes stays your own command, outside the kit." % DATA_KINDS[k]
        if store_target:
            return DENY, "Deleting a store's parts is refused."
        if flag_value(args, "-f", "--filename") or flag_value(args, "-k", "--kustomize"):
            return ASK, "That deletes what a file names: read the file first."
        return ASK, "That deletes something: say yes only if you mean it."
    if verb == "scale":
        replicas = flag_value(args, "--replicas")
        if replicas is not None and replicas.strip() == "0":
            if any(k in ("statefulset", "statefulsets", "sts") for k, _ in kinds) or store_target or ns == "openbao":
                return DENY, "Scaling a store to zero is refused."
        return ASK, "That scales a workload."
    if verb == "patch" and re.search(r'"instances"\s*:\s*0\b|hibernation', " ".join(args)):
        return DENY, "Scaling a store to zero is refused."
    if verb in WRITE_VERBS:
        return ASK, "That writes to the cluster: say yes only if you mean it, and the write-up lists it as drift where a delivery owns it."
    return ASK, "`kubectl %s` isn't one of the reads triage needs." % verb


def judge_sql(sql):
    if WRITE_SQL.search(sql or ""):
        return DENY, "Any write to afk-pg is refused, and so is a query that could write."
    return ASK, "A query outside the kit's fixed ones: say yes only if it reads ids, states, counts and times, never a payload, a body or transcript text."


def judge_words(words, assigns):
    prog_path = words[0]
    prog = os.path.basename(prog_path)
    args = words[1:]
    if "restore" in prog.lower():
        return DENY, "A restore is refused: restoring over production stays your own command, outside the kit."
    if prog in KUBE_PROGS or prog.startswith("kubectl-"):
        return judge_kube(prog, args, assigns)
    if prog == "helm":
        return judge_helm(args, assigns)
    if prog in ("terraform", "tofu", "terragrunt"):
        if any(a in ("apply", "destroy") for a in args) or "-destroy" in args or any(a.startswith("-destroy=") and a != "-destroy=false" for a in args):
            return DENY, "Any Terraform apply or destroy is refused: a root changes only by its delivery."
        return ASK, "Terraform from the kit: say yes only if you mean it."
    if prog in ("pg_restore", "pg_basebackup", "barman-cloud-restore"):
        return DENY, "A restore is refused."
    if prog in ("psql", "pgcli"):
        return judge_sql(flag_value(args, "-c", "--command") or ("x" if "-f" in args or "--file" in args else ""))
    if prog in ("bao", "vault"):
        if positional(args)[:1] == ["status"]:
            return None
        return DENY, "The kit reaches OpenBao only for its seal status."
    if prog in ("az", "aws", "gcloud", "velero", "ovhai"):
        low = [a.lower() for a in args]
        if "restore" in low:
            return DENY, "A restore is refused."
        if "delete" in low or "purge" in low or "destroy" in low:
            return DENY, "Deleting data or infrastructure stays your own command, outside the kit."
        if prog == "az" and "keyvault" in low and "secret" in low and any(x in low for x in ("show", "download")):
            return DENY, "Reading a Secret's values is refused."
        if prog == "az" and "aks" in low and "command" in low:
            return DENY, "`az aks command invoke` runs commands inside the cluster, which the kit never does."
        return None
    if prog == "triage.py" or (prog in INTERPRETERS and args and os.path.basename(args[0]) == "triage.py"):
        rest = args[1:] if prog in INTERPRETERS else args
        if assigns:
            return DENY, "Triage runs only as itself: an environment set before it could swap the programs it hands the store's password to."
        if os.path.basename(args[0] if prog in INTERPRETERS else prog) == "triage.py" and rest[:1] == ["sql"]:
            return judge_sql(" ".join(rest[1:]))
        return None
    if prog in INTERPRETERS and args:
        script = next((a for a in args if not a.startswith("-")), "")
        if "restore" in os.path.basename(script).lower():
            return DENY, "A restore is refused."
        return ASK, "A script the kit can't read through: say yes only if you know what it does."
    if prog in SHELLS and args:
        script = next((a for a in args if not a.startswith("-")), None)
        if script and os.path.isfile(script):
            try:
                return judge(open(script).read())
            except OSError:
                pass
        if script and "restore" in os.path.basename(script).lower():
            return DENY, "A restore is refused."
        return None
    if prog_path.startswith(("./", "../")) or prog_path.startswith("/") and os.path.isfile(prog_path) and not prog_path.startswith(("/usr/", "/bin/", "/opt/homebrew/")):
        if not os.path.isfile(prog_path):
            return ASK, "A script the kit can't read through: say yes only if you know what it does."
        try:
            with open(prog_path) as f:
                head = f.read(200000)
            if head.startswith("#!") and re.match(r"#!.*\b(ba|z|da|k)?sh\b", head):
                return judge(head)
        except (OSError, UnicodeDecodeError):
            pass
        return ASK, "A script the kit can't read through: say yes only if you know what it does."
    if prog in ("export", "declare", "typeset", "set") and any(re.match(r"^(PATH|PYTHON\w*|PG\w*)=", a) for a in args):
        return DENY, "Changing PATH, PYTHON* or PG* could swap the programs triage hands the store's password to."
    if prog == "eval":
        return judge(" ".join(args))
    return None


# ---------------------------------------------------------------- a shared cell (AFK-11320)


class Refused(Exception):
    """A deny on a shared cell's context, with its reason."""


def refuse_if(cond, why):
    if cond:
        raise Refused(why)


Command = namedtuple("Command", "args assigns verb helm")


def kit_dir():
    """The installation's breakglass/: Claude Code's project directory, or
    three up from this hook as `.claude/kit/hooks/` reaches it."""
    return os.environ.get("CLAUDE_PROJECT_DIR") or os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def read_env(path):
    out = {}
    if os.path.isfile(path):
        with open(path) as f:
            for line in f:
                m = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)=(.*)$", line.strip())
                if m:
                    out[m.group(1)] = m.group(2).strip().strip("\"'")
    return out


def cell_contexts(root, keys):
    """{context: cell} for each cell under cells/ whose map key is in `keys`."""
    out = {}
    for envfile in glob.glob(os.path.join(root, "cells", "*", "cell.env")):
        env = read_env(envfile)
        name = env.get("CELL_NAME") or os.path.basename(os.path.dirname(envfile))
        if name.replace("-", "_") in keys:
            out[env.get("CELL_KUBE_CONTEXT")] = name
    out.pop(None, None)
    return out


_shared = {}


def shared_cells():
    """({context: cell}, the map's digest, whether the map names any shared
    cell). Where it names none, nothing here judges."""
    kit = kit_dir()
    if kit not in _shared:
        path = os.path.join(kit, "map.env")
        keys = {k[len("CLIENTS_"):] for k in read_env(path) if k.startswith("CLIENTS_")}
        digest = hashlib.sha256(open(path, "rb").read()).hexdigest() if keys else None
        _shared[kit] = (cell_contexts(os.path.dirname(kit), keys), digest, bool(keys))
    return _shared[kit]


def load_reads():
    try:
        with open(os.path.join(kit_dir(), READS_FILE)) as f:
            entries = json.load(f).get("contexts", [])
    except (OSError, ValueError, AttributeError):
        return []
    return [e for e in entries if isinstance(e, dict)]


def reads_for(context, cell, digest):
    """triage's entries for the context, or None where it has none, or one
    stamped with another map."""
    mine = [e for e in load_reads() if (e.get("context"), e.get("cell")) == (context, cell)]
    stale = [e for e in mine if e.get("map") != digest]
    return None if stale or not mine else mine


def expand(value, env):
    """A path as the shell would hand it over, each part of a colon list
    alike, or None where it still holds an expansion the guard can't make."""
    parts = []
    for part in value.split(":"):
        part = env.get("HOME", "~") + part[1:] if part.startswith("~") else part
        parts.append(re.sub(r"\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?", lambda m: env.get(m.group(1), m.group(0)), part))
    out = ":".join(parts)
    return None if re.search(r"[$`]", out) else out


def command_env(assigns):
    """The environment the command's kubectl runs with, or None where
    `env -i` or an expansion leaves it unreadable."""
    refuse_if(any(name == "*" for name, _ in assigns), "`env -i` leaves the kubeconfig the guard would read unknown")
    env = assigned(assigns)
    env.update({name: expand(env[name], env) for name in KUBE_VARS if name in env})
    return None if None in (env.get("HOME", ""), env.get("KUBECONFIG", "")) else env


def assigned(assigns):
    """os.environ as the command's `VAR=` words and `env -u` leave it."""
    unset = {name for name, _ in assigns}
    env = {k: v for k, v in os.environ.items() if k not in unset}
    env.update({name: value for name, value in assigns if value is not None})
    return env


def config_view(args, assigns):
    """kubectl's `config view` for the command, with the environment it runs
    in, or None where either can't be read."""
    env = command_env(assigns) or {}
    flag = flag_value(args, "--kubeconfig")
    flag = expand(flag, env) if flag is not None else ""
    exe = shutil.which("kubectl")
    if None in (exe, flag) or not env:
        return None
    return [exe, "config", "view", "-o", "json"] + (["--kubeconfig", flag] if flag else []), env


def kubeconfig(args, assigns):
    """The merged kubeconfig the command would run on, read by kubectl's own
    `config view` (its merge of a colon-separated KUBECONFIG included), or
    None where it can't be read."""
    view = config_view(args, assigns)
    if view is None:
        return None
    try:
        r = subprocess.run(view[0], capture_output=True, text=True, timeout=10, env=view[1])
        cfg = json.loads(r.stdout) if r.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return None
    return cfg if isinstance(cfg, dict) else None


def named(cfg, kind):
    return {x.get("name"): x.get(kind[:-1]) or {} for x in cfg.get(kind) or []}


def resolve(cmd):
    """(context, namespace, its cluster's server, a context's server by name),
    or None where the kubeconfig names no such context."""
    cfg = kubeconfig(cmd.args, cmd.assigns) or {}
    contexts, clusters = named(cfg, "contexts"), named(cfg, "clusters")
    name = flag_value(cmd.args, "--kube-context" if cmd.helm else "--context") or cfg.get("current-context")
    if name not in contexts:
        return None

    def server(context):
        return clusters.get((contexts.get(context) or {}).get("cluster"), {}).get("server")

    ns = flag_value(cmd.args, "-n", "--namespace") or contexts[name].get("namespace") or "default"
    return name, ns, server(name), server


def target(cmd, cells):
    """(cell, its context as the map names it, namespace): a context whose
    name or cluster server is a shared cell's is that cell's."""
    r = resolve(cmd)
    refuse_if(r is None, "The kit couldn't read which context and namespace that %s runs on, and this installation has a shared cell" % ("helm" if cmd.helm else "kubectl"))
    context, ns, server, server_of = r
    by_server = [c for ctx, c in cells.items() if server and server_of(ctx) == server]
    cell = cells.get(context) or next(iter(by_server), None)
    return cell, next((ctx for ctx, c in cells.items() if c == cell), context), ns


def refused_pod(name, entry):
    """Why a pod's own reads are refused, or None: it is another client's, or
    was made since triage read the namespace. A workload's name reaches every
    pod it prefixes."""
    def hits(pods):
        return any(p == name or p.startswith(name + "-") for p in pods or [])
    if hits(entry.get("pods")):
        return "is, or makes, a pod of another client"
    return None if hits(entry.get("podsRead")) else "names no pod triage read there; run triage again if it is new"


def raw_path(path):
    """The path as the API server routes it: percent-decoded once, repeated
    slashes collapsed, `.` and `..` resolved; None where kubectl's own URL
    reading could part from it (a `#` fragment, a leading `//` it reads as
    a host) or a `%` or a backslash is left to guess at."""
    if "#" in path or path.startswith("//"):
        return None
    path = urllib.parse.unquote(path.split("?")[0])
    if re.search(r"[%\\]", path):
        return None
    return posixpath.normpath("/" + re.sub(r"/+", "/", path).strip("/"))


SAFE_RAW = re.compile(r"^/(version|healthz|livez|readyz|openapi)(/.*)?$|^/$|^/apis?$|^/api/v1$|^/apis/[^/]+(/[^/]+)?$"
                      r"|^/(api/v1|apis/metrics\.k8s\.io/v1beta1)/nodes(/[^/]+)?$")
NAMESPACED_RAW = re.compile(r"^/(?:api/v1|apis/[^/]+/[^/]+)/namespaces/([^/]+)(/.*)?$")


def judge_raw(path, entries, cell):
    path = raw_path(path)
    refuse_if(path is None, "On cell %s: a raw path the kit can't read as the API server will" % cell)
    if SAFE_RAW.match(path):
        return
    m = NAMESPACED_RAW.match(path)
    refuse_if(not m, "On cell %s: a raw path the kit can't place in a namespace it may read" % cell)
    for e in entries:
        judge_raw_in(m.group(1), m.group(2) or "", e, cell)


def judge_raw_in(ns, rest, entry, cell):
    refuse_if(ns not in entry.get("namespaces", []), "On cell %s: namespace %s isn't one the kit may read" % (cell, ns))
    if ns != entry.get("namespace"):
        return
    refuse_if(rest == "/pods", "On cell %s: every pod of the cell's own namespace, other clients' among them" % cell)
    pod = re.match(r"^/pods/([^/]+)", rest)
    why = pod and refused_pod(pod.group(1), entry)
    refuse_if(why, "On cell %s: pod %s %s" % (cell, pod and pod.group(1), why))


def field_output(args):
    """Whether the command prints objects' fields, past a listing's columns."""
    output = (flag_value(args, "-o", "--output") or "").lower()
    printed = [output not in LISTINGS, flag_value(args, "--template") is not None, "--show-labels" in args,
               flag_value(args, "-L", "--label-columns") is not None]
    return any(printed)


def named_targets(words):
    """The objects a get or describe names, or None where its kinds are none
    that is or makes a pod."""
    if not words or "/" in words[0]:
        return words
    kinds = {k.split(".")[0] for k in words[0].lower().split(",")}
    return words[1:] if kinds & POD_KINDS else None


def not_ports(words):
    """Every word of logs, attach, exec or port-forward but a port, each a
    pod it may reach: a flag the guard misread can't hide the pod behind it."""
    return [w for w in words if not PORT_SPEC.match(w)]


def without(words, verb):
    """The words but the verb's first, wherever it stands among them."""
    i = words.index(verb) if verb in words else len(words)
    return words[:i] + words[i + 1:]


def pod_targets(args, verb):
    """The objects whose own logs or fields the command reads, or None where
    it reads none of a pod's."""
    words = without(positional(args, SHARED_VALUED), verb)
    if verb in ("logs", "attach", "exec", "port-forward"):
        return not_ports(words)
    if verb == "events" and flag_value(args, "--for"):
        return [flag_value(args, "--for")]
    if verb == "describe":
        return named_targets(words)
    return named_targets(words) if verb in OUTPUT_VERBS and field_output(args) else None


def pod_why(target, entry):
    kind, _, name = target.rpartition("/")
    if kind and kind.lower().split(".")[0] not in POD_KINDS:
        return None
    why = refused_pod(name, entry)
    return why and "%s %s" % (name, why)


def judge_cell_pods(args, verb, entry):
    """In the cell's own namespace, a read that reaches a pod's own logs or
    fields names each object, and none another client's."""
    targets = pod_targets(args, verb)
    if targets is None:
        return None
    if not targets or flag_value(args, "-l", "--selector") is not None:
        return "`%s` there must name each object, since other clients' pods sit in that namespace" % verb
    return next((w for w in (pod_why(t, entry) for t in targets) if w), None)


def judge_namespace(cmd, ns, entry, cell):
    refuse_if(ns not in entry.get("namespaces", []), "Namespace %s on cell %s is another client's, or newer than triage's last read: "
              "the kit reads only nodes, the cell's own namespace and those of own and agreeing clients" % (ns, cell))
    if cmd.helm or ns != entry.get("namespace"):
        return
    why = judge_cell_pods(cmd.args, cmd.verb, entry)
    refuse_if(why, "In %s on cell %s: %s" % (ns, cell, why))


def judge_scope(cmd, cell, ns, entries):
    a = cmd.args
    refuse_if("-A" in a or "--all-namespaces" in a, "Cell %s serves several clients: name a namespace the kit may read, never every namespace" % cell)
    refuse_if(cmd.verb == "proxy", "`kubectl proxy` would open every client's namespaces on cell %s" % cell)
    refuse_if(cmd.verb == "cluster-info" and "dump" in positional(a, SHARED_VALUED), "`kubectl cluster-info dump` reads every namespace on cell %s" % cell)
    raw = None if cmd.helm else flag_value(a, "--raw")
    if raw is not None:
        return judge_raw(raw, entries, cell)
    for e in entries:
        judge_namespace(cmd, ns, e, cell)


def take_short(args, i, flags, short_valued):
    """A run of shorthands at args[i] (`-Aw`, `-nX`, `-n=X`, `-n X`); the
    index after what it took."""
    body = args[i][1:]
    for j, ch in enumerate(body):
        taken = short_flag(ch, body[j + 1:], (args[i + 1:] or [""])[0], short_valued)
        flags.append(taken[0])
        flags.extend(unplaced(args[i + 1:]) if taken[1] == 2 else [])
        if taken[1]:
            return i + taken[1]
    return i + 1


def short_flag(ch, rest, after, short_valued):
    """One shorthand of a run, the run's `rest` after it and the word `after`
    the run: (the flag, how many words the run took), 0 where the run goes
    on."""
    if ch in short_valued:
        value = rest[1:] if rest.startswith("=") else rest
        return ("-" + ch, value if rest else after), 1 if rest else 2
    if rest.startswith("="):
        return ("-" + ch, rest[1:].lower() not in ("false", "0") or False), 1
    return ("-" + ch, True), 0


def unplaced(after):
    """The mark for a flag that takes the next word as its value where that
    word is itself a flag, which the guard can't place."""
    return [(UNPLACED, True)] if after[:1] and after[0].startswith("-") else []


def take_long(args, i, flags):
    """A long flag at args[i], its alias named by its shorthand; the index
    after what it took."""
    name, eq, value = args[i].partition("=")
    name = LONG_ALIASES.get(name, name)
    if name not in SHARED_VALUED:
        flags.append((name, not eq or value.lower() not in ("false", "0") or False))
        return i + 1
    flags.append((name, value if eq else (args[i + 1:] or [""])[0]))
    flags.extend([] if eq else unplaced(args[i + 1:]))
    return i + 1 if eq else i + 2


def take(args, i, out, short_valued):
    """The flag or word at args[i], into out's flags or words; the index after."""
    flags, words = out
    a = args[i]
    if a == "--":
        words += args[i + 1:]
        return len(args)
    if a.startswith("--"):
        return take_long(args, i, flags)
    if a.startswith("-") and len(a) > 1:
        return take_short(args, i, flags, short_valued)
    words.append(a)
    return i + 1


def pflag_args(args, short_valued):
    """args as pflag reads them, each flag in one form (`-n X`, `-A`), a
    boolean set false dropped, only the last of a repeated flag kept, then
    the words that aren't flags."""
    flags, words, i = [], [], 0
    while i < len(args):
        i = take(args, i, (flags, words), short_valued)
    last = dict(flags)
    return [w for name, value in last.items() if value is not False for w in flag_words(name, value)] + words


def flag_words(name, value):
    """A flag in its one form: a boolean whose name elsewhere takes a value
    (logs' -f) as `-f=true`, so a later reading can't take a word for it."""
    if value is not True:
        return [name, value]
    return [name + "=true"] if name in SHARED_VALUED else [name]


def shared_args(args, plugin, helm):
    """(args as pflag reads them for the command's own verb, the verb). The
    verb is found as cobra finds it: each flag before it without `=` takes
    the next word unless the root knows it as a boolean. `kubectl logs` is
    read with -f and -p as booleans. A plugin's name stands first, as its
    verb."""
    args = [plugin] + args if plugin else args
    verb = cobra_verb(args, HELM_ROOT_BOOLS if helm else KUBE_ROOT_BOOLS)
    short = HELM_SHORT_VALUED if helm else LOGS_SHORT_VALUED if verb == "logs" else KUBE_SHORT_VALUED
    return pflag_args(args, short), verb


def cobra_verb(args, root_bools):
    i = 0
    while i < len(args):
        width = flag_width(args[i], root_bools)
        if not width:
            return args[i]
        i += width
    return ""


def flag_width(word, root_bools):
    """How many words cobra passes over for a flag before the verb, 0 for a
    word that isn't one: one for `--x=v`, a shorthand run (`-nX`) or a
    root boolean, two for any other `--x` or `-x`."""
    if word == "--" or not word.startswith("-"):
        return 0
    joined = "=" in word or not word.startswith("--") and len(word) > 2
    return 1 if joined or word in root_bools else 2


def reads_nothing(cmd):
    """Whether the command's verb reads no namespace."""
    if cmd.helm:
        return cmd.verb in HELM_LOCAL
    return cmd.verb in LOCAL_VERBS or positional(cmd.args, SHARED_VALUED)[:2] == ["auth", "whoami"]


def judge_shared(args, assigns, plugin=None, helm=False):
    """deny, or None, for a kubectl or helm command on an installation whose
    map names a shared cell."""
    cells, digest, any_shared = shared_cells()
    args, verb = shared_args(args, plugin, helm)
    cmd = Command(args, assigns, verb, helm)
    if not any_shared or reads_nothing(cmd):
        return None
    try:
        judge_on_shared(cmd, cells, digest)
    except Refused as e:
        return DENY, "%s (AFK-11320)." % e
    return None


def judge_on_shared(cmd, cells, digest):
    overrides = [a for a in cmd.args if a.split("=", 1)[0] in OVERRIDES]
    refuse_if(overrides, "On an installation with a shared cell the kit reads a cluster only through a context in your kubeconfig, "
              "never one -s, --server, --token, --cluster or --user sets beside it")
    refuse_if(UNPLACED in cmd.args, "The kit can't place a flag that takes the next word, itself a flag, as its value: join such a value to its flag with `=`")
    first = positional(cmd.args, SHARED_VALUED)[:1]
    refuse_if(first != [cmd.verb], "The kit can't place the word before `%s` as kubectl would: put the verb first, then its flags" % cmd.verb)
    cell, context, ns = target(cmd, cells)
    if cell is None:
        return
    entries = reads_for(context, cell, digest)
    refuse_if(entries is None, "Triage hasn't read what the kit may read on cell %s since its map changed: run `python3 .claude/kit/triage.py` first" % cell)
    judge_scope(cmd, cell, ns, entries)


def is_kube(prog):
    name = os.path.basename(prog[0]) if prog else ""
    return name in KUBE_NAMES or name.startswith("kubectl-")


def judge_before(assigns, prog):
    """A run before a kubectl or helm that changes the kubeconfig it reads."""
    names = {n for n, _ in assigns}
    refuse_if(not prog and names & KUBE_VARS, "Setting KUBECONFIG or HOME before a kubectl or helm in the same command is refused on an installation "
              "with a shared cell: give `--kubeconfig` or `--context` to the command itself")
    name = os.path.basename(prog[0]) if prog else ""
    exported = [a for a in prog[1:] if a.split("=", 1)[0] in KUBE_VARS]
    refuse_if(name in EXPORTERS and exported, "Exporting or unsetting KUBECONFIG or HOME before a kubectl or helm in the same command is refused on "
              "an installation with a shared cell")
    refuse_if(name in ("source", "."), "Sourcing a file before a kubectl or helm in the same command is refused on an installation with a shared "
              "cell: it could change the kubeconfig the guard judged")


def judge_fetch(prog):
    """A cluster's credentials fetched beside a kubectl or helm."""
    low = [os.path.basename(a).lower() for a in prog]
    fetched = [f for f in FETCH_CREDENTIALS if set(f) <= set(low) and low[:1] == [f[0]]]
    refuse_if(fetched, "Fetching a cluster's credentials in the same command as a kubectl or helm is refused on an installation with a shared "
              "cell: it can change the current context")


def judge_order(runs):
    """On an installation with a shared cell, a command that changes the
    kubeconfig in effect before a kubectl or helm in it, or fetches a
    cluster's credentials beside one: the guard judged the kubeconfig the
    command started with."""
    progs = [unwrap(w) for w in runs]
    kube = [i for i, (_, prog) in enumerate(progs) if is_kube(prog)]
    if not kube:
        return None
    try:
        judge_progs(progs, kube[-1])
    except Refused as e:
        return DENY, "%s (AFK-11320)." % e
    return None


def judge_progs(progs, last):
    if not shared_cells()[2]:
        return
    for assigns, prog in progs[:last]:
        judge_before(assigns, prog)
    for _, prog in progs:
        judge_fetch(prog)


def judge_config_write(rest):
    if rest[:1] and rest[0] in CONFIG_SWITCHES:
        return DENY, "Changing the current context or a cluster in your kubeconfig is refused: the guard judges each command by the context it reads there (AFK-11320)."
    return ASK, "That changes your kubeconfig."


def judge_kube(prog, args, assigns):
    plugin = prog[len("kubectl-"):].replace("_", "-") if prog.startswith("kubectl-") else None
    v = judge_kubectl(args, plugin=plugin)
    if v and v[0] == DENY:
        return v
    return judge_shared(args, assigns, plugin=plugin) or v


def judge_helm(args, assigns):
    v = judge_shared(args, assigns, helm=True)
    verb = (positional(args, HELM_VALUED) or [""])[0]
    if v:
        return v
    if verb in ("uninstall", "delete", "del", "un"):
        return DENY, "`helm uninstall` is refused."
    if verb in ("list", "ls", "status", "get", "history", "hist", "show", "inspect", "search", "template", "version", "env", "lint", "diff", "repo", "dependency", "dep"):
        return None
    return ASK, "`helm %s` changes a release: the write-up lists it as drift from its delivery." % verb


def skip_wrapper(words, i, env, assigns):
    """Past a wrapper's flags from words[i]; `env -u NAME` and `env -i` are
    kept in `assigns`, as (NAME, None) and ("*", None)."""
    while i < len(words) and wrapper_flag(words[i]):
        i += env_flag(words, i, assigns) if env else 1
    return i


def wrapper_flag(word):
    return word.startswith("-") or bool(re.match(r"^[0-9.]+[smhd]?$", word))


def env_flag(words, i, assigns):
    """How many words `env`'s flag at words[i] takes, keeping what it unsets."""
    w = words[i]
    if w in ("-u", "--unset") and i + 1 < len(words):
        assigns.append((words[i + 1], None))
        return 2
    if w.startswith("--unset="):
        assigns.append((w.split("=", 1)[1], None))
    if w in ("-i", "--ignore-environment", "-"):
        assigns.append(("*", None))
    return 1


def judge(command):
    """deny, ask or None for one Bash command, with the reason."""
    try:
        runs = split_commands(command)
    except ValueError:
        return ASK, "The kit couldn't read that command (unbalanced quotes): say yes only if you know what it does."
    return judge_order(runs) or judge_runs(runs)


def judge_runs(runs):
    worst = None
    for words in runs:
        if words == ["(too deep)"]:
            return ASK, "The command nests too deep for the kit to read."
        assigns, prog = unwrap(words)
        if not prog:
            continue
        v = judge_words(prog, assigns)
        if v and v[0] == DENY:
            return v
        if v and worst is None:
            worst = v
    return worst


def judge_each(commands):
    """--judge's verdicts, a line each naming its command, for tests."""
    for command in commands:
        v = judge(command)
        print(json.dumps({"command": command, "decision": v[0] if v else None, "reason": v[1] if v else None}))
    return 0


def main():
    if sys.argv[1:2] == ["--judge"]:
        return judge_each(sys.argv[2:])
    try:
        call = json.load(sys.stdin)
    except ValueError:
        return 0
    if call.get("tool_name") != "Bash":
        return 0
    v = judge((call.get("tool_input") or {}).get("command", ""))
    if v:
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": v[0], "permissionDecisionReason": v[1]}}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
