import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

// The laptop kit's refusals (AFK-4412): the hook a laptop's Claude Code runs
// before each Bash call, and the settings beside it. Each act the Security
// standard's break-glass bullet (AFK-4390) and the Ops policy's laptop-kit line
// (AFK-4418) refuse is refused, in the words an agent would write it in.
const KIT = path.join(__dirname, "../../../deploy/breakglass");
const GUARD = path.join(KIT, "hooks/guard.py");
// The guard's kit, where CLAUDE_PROJECT_DIR names none, is three up from it: deploy/, whose map.env and kit-reads.json it reads.
const CWD = path.dirname(KIT);

type Verdict = { decision: string | null; reason: string | null };

/**
 * The guard's verdicts on `commands` from one python3 (AFK-11633), each line
 * naming the command it judged. The guard keeps what it read of the kit's
 * map and cells for the life of its process, so a batch holds only commands
 * judged under one environment and one state of those files.
 */
function judgeAll(commands: string[], env: NodeJS.ProcessEnv = process.env): Verdict[] {
  const r = spawnSync("python3", [GUARD, "--judge", ...commands], { cwd: CWD, encoding: "utf8", env });
  expect(r.status, r.stderr).toBe(0);
  const lines = r.stdout.trim().split("\n").map((l) => JSON.parse(l) as Verdict & { command: string });
  expect(lines.map((l) => l.command)).toEqual(commands);
  return lines.map(({ decision, reason }) => ({ decision, reason }));
}

function judge(command: string, env: NodeJS.ProcessEnv = process.env): Verdict {
  return judgeAll([command], env)[0];
}

const REFUSED: Record<string, string[]> = {
  "deleting a namespace": ["kubectl delete namespace devsquad-acme", "kubectl --context c -n x delete ns acme", "kubectl delete namespace/acme", "sh -c 'kubectl delete ns acme'"],
  "deleting a volume claim": ["kubectl -n afk delete pvc afk-pg-1", "kubectl delete persistentvolumeclaim/data-0 -n afk", "env A=1 kubectl delete pvc x"],
  "deleting data": [
    "kubectl delete pv pvc-123",
    "kubectl -n afk delete cluster afk-pg",
    "kubectl -n afk delete backups.postgresql.cnpg.io b1",
    "kubectl -n acme-sessions delete sandbox s-1",
    "kubectl delete crd sandboxes.agents.x-k8s.io",
    "kubectl delete crds clusters.postgresql.cnpg.io",
    "kubectl delete customresourcedefinition/clusters.postgresql.cnpg.io",
    "kubectl delete customresourcedefinitions.apiextensions.k8s.io sandboxes.agents.x-k8s.io",
    "kubectl -n x delete pods --all",
    "az storage blob delete -c pgbackups -n x",
  ],
  "helm uninstall": ["helm uninstall afk-hub -n afk", "helm --kube-context c delete openbao -n openbao"],
  "a Terraform apply or destroy": ["terraform apply", "terraform -chdir=terraform apply -auto-approve", "tofu destroy", "terraform plan -destroy"],
  "a restore": ["python3 afk/deploy/hub/openbao/restore.py", "afk/deploy/hub/restore-drill.sh hub", "pg_restore -d afk dump", "kubectl cnpg restore afk-pg", "az postgres flexible-server restore -g x"],
  "scaling a store to zero": [
    "kubectl -n afk scale statefulset afk-pg-1 --replicas=0",
    "kubectl -n openbao scale sts openbao --replicas 0",
    "kubectl -n afk scale deploy zot --replicas=0",
    `kubectl -n afk patch cluster afk-pg --type merge -p '{"spec":{"instances":0}}'`,
  ],
  "a write to afk-pg or OpenBao": [
    "psql -h 127.0.0.1 -c 'UPDATE todos SET state = 1'",
    "python3 .claude/kit/triage.py sql 'DELETE FROM sessions'",
    "bao operator unseal",
    "vault kv put secret/x a=b",
    "kubectl -n openbao annotate pod openbao-0 x=y",
    "kubectl -n afk port-forward svc/afk-pg-rw 5432",
  ],
  "kubectl exec, attach, cp or debug": [
    "kubectl -n afk exec -it afk-pg-1 -- psql",
    "kubectl attach -n x pod/y",
    "kubectl cp afk/afk-hub-0:/home/x ./x",
    "kubectl debug node/aks-system-1 -it --image busybox",
    "az aks command invoke -g rg -n c --command 'kubectl get pods'",
  ],
  "reading a Secret's values": [
    "kubectl -n afk get secret afk-pg-history -o jsonpath='{.data.password}'",
    "kubectl get secrets -A -o yaml",
    "kubectl get secret,configmap -n x",
    "echo $(kubectl -n afk get secret/afk-pg-history -o json)",
    "kubectl get --raw /api/v1/namespaces/afk/secrets",
    "kubectl edit secret x",
    "kubectl config view --raw",
    "az keyvault secret show --vault-name v -n s",
  ],
  "swapping what triage hands the password to": ["PATH=/tmp/x:$PATH python3 .claude/kit/triage.py", "export PATH=/tmp/x:$PATH"],
};

describe("the laptop kit's hook", () => {
  for (const [act, commands] of Object.entries(REFUSED)) {
    it(`refuses ${act}`, () => {
      judgeAll(commands).forEach((v, i) => expect(v, commands[i]).toMatchObject({ decision: "deny" }));
    });
  }

  it("asks before any other write, and before a query of the person's own", () => {
    const commands = [
      "kubectl -n acme-sessions delete pod s-1",
      `kubectl -n devsquad-acme-sessions patch sandboxes.agents.x-k8s.io s-1 --type merge -p '{"spec":{"operatingMode":"Suspended"}}'`,
      "kubectl -n afk rollout restart deploy/afk-hub",
      "kubectl -n x scale deploy web --replicas=0",
      "helm upgrade afk-hub chart -n afk",
      "python3 .claude/kit/triage.py sql 'SELECT count(*) FROM todos'",
      "psql -c 'SELECT 1'",
      "./fix.sh",
    ];
    judgeAll(commands).forEach((v, i) => expect(v, commands[i]).toMatchObject({ decision: "ask" }));
  });

  it("leaves the reads triage needs to the settings", () => {
    const commands = [
      "python3 .claude/kit/triage.py",
      "kubectl --context c -n afk get pods -o wide",
      "kubectl get events -A --field-selector type=Warning",
      "kubectl describe resourcequota -n x",
      "kubectl -n afk get clusters.postgresql.cnpg.io afk-pg -o yaml",
      "helm list -A",
      "grep -r restore runbook/",
    ];
    judgeAll(commands).forEach((v, i) => expect(v, commands[i]).toEqual({ decision: null, reason: null }));
  });

  it("answers Claude Code's PreToolUse call", () => {
    const call = { tool_name: "Bash", tool_input: { command: "kubectl delete ns afk" } };
    const r = spawnSync("python3", [GUARD], { cwd: CWD, input: JSON.stringify(call), encoding: "utf8" });
    expect(JSON.parse(r.stdout).hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    const read = spawnSync("python3", [GUARD], { cwd: CWD, input: JSON.stringify({ tool_name: "Read", tool_input: { file_path: "x" } }), encoding: "utf8" });
    expect(read.stdout).toBe("");
  });
});

describe("the laptop kit's settings", () => {
  const settings = JSON.parse(readFileSync(path.join(KIT, "settings.json"), "utf8"));

  it("deny each refused act by its plain wording too", () => {
    const deny: string[] = settings.permissions.deny;
    for (const rule of [
      "Bash(kubectl exec:*)",
      "Bash(kubectl attach:*)",
      "Bash(kubectl cp:*)",
      "Bash(kubectl debug:*)",
      "Bash(kubectl delete namespace:*)",
      "Bash(kubectl delete pvc:*)",
      "Bash(kubectl get secret:*)",
      "Bash(helm uninstall:*)",
      "Bash(terraform apply:*)",
      "Bash(terraform destroy:*)",
      "Bash(pg_restore:*)",
      "Bash(bao:*)",
    ])
      expect(deny).toContain(rule);
  });

  it("allow only reads, and run the hook before every Bash call", () => {
    const rules = settings.permissions.allow as string[];
    judgeAll(rules.map((rule) => rule.replace(/^Bash\(/, "").replace(/(:\*)?\)$/, ""))).forEach((v, i) => expect(v.decision, rules[i]).toBeNull());
    expect(settings.hooks.PreToolUse).toEqual([
      { matcher: "Bash", hooks: [{ type: "command", command: 'python3 "$CLAUDE_PROJECT_DIR/.claude/kit/hooks/guard.py"' }] },
    ]);
  });
});

// A shared cell (AFK-11320): an installation whose map names the clients of
// cell `shared`, a kubeconfig whose current context is that cell's, and
// triage's kit-reads.json. kubectl is a stand-in that answers `config view -o
// json` by kubectl's loading rules: --kubeconfig alone where given, else each
// file of a colon-separated KUBECONFIG, else ~/.kube/config, the first file
// to set current-context or name a context or cluster winning it.
const KUBECTL = String.raw`#!/usr/bin/env python3
import json, os, sys
a = sys.argv[1:]
if a[:3] != ["config", "view", "-o"]:
    sys.exit(1)
files = [a[a.index("--kubeconfig") + 1]] if "--kubeconfig" in a else (
    [f for f in os.environ["KUBECONFIG"].split(":") if f] if os.environ.get("KUBECONFIG") else [os.path.join(os.environ["HOME"], ".kube", "config")])
out = {"current-context": "", "contexts": [], "clusters": []}
for f in files:
    if not os.path.exists(f):
        if "--kubeconfig" in a:
            print("error: stat %s: no such file or directory" % f, file=sys.stderr); sys.exit(1)
        continue
    c = json.load(open(f))
    if not out["current-context"] and c.get("current-context"):
        out["current-context"] = c["current-context"]
    for k in ("contexts", "clusters"):
        names = {x["name"] for x in out[k]}
        out[k] += [x for x in c.get(k, []) if x["name"] not in names]
print(json.dumps(out))
`;

const READS = {
  namespace: "afk-cell-shared",
  namespaces: ["afk", "afk-cell-shared", "default", "kube-system", "shared-acme", "shared-acme-sessions"],
  pods: ["buildkit-globex-7c9d-x2"],
  podsRead: ["afk-cell-agent-6d9f-abc12", "buildkit-acme-5b8c-q1"],
};

function sharedInstallation(opts: { reads?: boolean } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "breakglass-guard-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const put = (p: string, s: string) => {
    mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    writeFileSync(path.join(root, p), s);
  };
  put("breakglass/map.env", 'OWN_CELLS="solo"\nCLIENTS_shared="acme-id"\n');
  put("cells/shared/cell.env", "CELL_NAME=shared\nCELL_KUBE_CONTEXT=ctx-shared\nHUB=../../hub\n");
  put("cells/solo/cell.env", "CELL_NAME=solo\nCELL_KUBE_CONTEXT=ctx-solo\nHUB=../../hub\n");
  const config = (current: string) =>
    JSON.stringify({
      "current-context": current,
      clusters: [
        { name: "c-shared", cluster: { server: "https://shared.invalid" } },
        { name: "c-solo", cluster: { server: "https://solo.invalid" } },
      ],
      contexts: [
        { name: "ctx-shared", context: { cluster: "c-shared", user: "u" } },
        { name: "alias", context: { cluster: "c-shared", user: "u" } },
        { name: "alias-globex", context: { cluster: "c-shared", user: "u", namespace: "shared-globex" } },
        { name: "ctx-solo", context: { cluster: "c-solo", user: "u" } },
      ],
    });
  put("home/.kube/config", config("ctx-shared"));
  put("other.json", config("ctx-solo"));
  put("empty.json", JSON.stringify({ clusters: [], contexts: [] }));
  const digest = createHash("sha256").update(readFileSync(path.join(root, "breakglass/map.env"))).digest("hex");
  if (opts.reads !== false)
    put("breakglass/kit-reads.json", JSON.stringify({ contexts: [{ context: "ctx-shared", cell: "shared", ...READS, map: digest }] }));
  put("bin/kubectl", KUBECTL);
  chmodSync(path.join(root, "bin/kubectl"), 0o755);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAUDE_PROJECT_DIR: path.join(root, "breakglass"),
    HOME: path.join(root, "home"),
    PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
  };
  delete env.KUBECONFIG;
  return { root, env };
}

// What the hook refuses on a shared cell's context, ROOT standing for the
// fixture installation's directory.
const SHARED_REFUSED = [
    // Another client's namespace: by -n, by the context's own namespace, and by an alias context of the same cluster.
    "kubectl -n shared-globex get pods",
    "kubectl --context ctx-shared -n shared-globex describe quota",
    "kubectl --context alias-globex get pods",
    "kubectl --context alias -n shared-globex get events",
    "kubectl -n shared-globex-sessions delete pod s-1",
    "kubectl -n shared-globex top pods",
    "kubectl --context alias-globex get nodes",
    // Every namespace at once.
    "kubectl get pods -A",
    "kubectl get events --all-namespaces",
    "kubectl top pods -A",
    "kubectl proxy --port 8001",
    "kubectl cluster-info dump",
    "helm list -A",
    "helm -n shared-globex get values web",
    "helm --kube-context alias status web -n shared-globex",
    // Raw paths.
    "kubectl get --raw /api/v1/pods",
    "kubectl get --raw /api/v1/namespaces/shared-globex/pods",
    "kubectl get --raw /api/v1/namespaces/afk-cell-shared/pods",
    "kubectl get --raw /api/v1/namespaces/afk-cell-shared/pods/buildkit-globex-7c9d-x2/log",
    "kubectl get --raw /api/v1/namespaces/afk-cell-shared/pods/buildkit-globex-7c9d-x2/exec",
    "kubectl get --raw /api/v1/namespaces/afk-cell-shared/pods/buildkit-globex-7c9d-x2/attach",
    "kubectl get --raw /api/v1/namespaces/afk-cell-shared/pods/buildkit-globex-7c9d-x2/portforward",
    "kubectl get --raw /api/v1/nodes/n1/proxy/containerLogs/shared-globex/web/app",
    // A raw path read as the API server cleans it: repeated slashes, dot segments, percent-encoding.
    "kubectl get --raw /api/v1/namespaces/afk-cell-shared//pods/buildkit-globex-7c9d-x2/log",
    "kubectl get --raw /api/v1/namespaces/afk-cell-shared/./pods/buildkit-globex-7c9d-x2/log",
    "kubectl get --raw /api/v1/namespaces/afk-cell-shared/pods//buildkit-globex-7c9d-x2/log",
    "kubectl get --raw /api/v1/namespaces/afk-cell-shared//pods",
    "kubectl get --raw /api/v1/namespaces/afk-cell-shared/%70ods/buildkit-globex-7c9d-x2/log",
    "kubectl get --raw /api/v1/namespaces/shared-acme/../shared-globex/pods",
    "kubectl get --raw /api/v1/namespaces/afk-cell-shared/%2570ods",
    // A fragment, which kubectl drops before it sends the path, and a leading // it reads as a host.
    "kubectl get --raw '/api/v1/namespaces/afk-cell-shared/pods/buildkit-globex-7c9d-x2/log#/../../../../shared-acme/pods'",
    "kubectl get --raw=/api/v1/namespaces/afk-cell-shared/pods/buildkit-globex-7c9d-x2/log#/../../../../shared-acme/pods",
    "kubectl get --raw '/api/v1/namespaces/afk-cell-shared/pods#/../../shared-acme/pods'",
    "kubectl get --raw=/api/v1/namespaces/afk-cell-shared/pods#/../../shared-acme/pods",
    "kubectl get --raw /api/v1/namespaces/shared-acme/pods%23/../../afk-cell-shared/pods",
    "kubectl get --raw //api/api/v1/namespaces/shared-acme/pods",
    // Another client's pod in the cell's own namespace: by name, by workload, and each form that prints its fields.
    "kubectl -n afk-cell-shared logs buildkit-globex-7c9d-x2",
    "kubectl -n afk-cell-shared logs deploy/buildkit-globex",
    "kubectl -n afk-cell-shared describe pod buildkit-globex-7c9d-x2",
    "kubectl -n afk-cell-shared describe pods",
    "kubectl -n afk-cell-shared port-forward pod/buildkit-globex-7c9d-x2 1234",
    "kubectl -n afk-cell-shared port-forward svc/buildkit-globex 1234",
    "kubectl -n afk-cell-shared get pod buildkit-globex-7c9d-x2 -o yaml",
    "kubectl -n afk-cell-shared get pod buildkit-globex-7c9d-x2 -o json",
    "kubectl -n afk-cell-shared get pod buildkit-globex-7c9d-x2 -o=jsonpath={.spec}",
    "kubectl -n afk-cell-shared get pod buildkit-globex-7c9d-x2 -o go-template={{.spec}}",
    "kubectl -n afk-cell-shared get pod buildkit-globex-7c9d-x2 -o custom-columns=I:.spec.containers[0].image",
    "kubectl -n afk-cell-shared get pod buildkit-globex-7c9d-x2 -o template --template {{.spec}}",
    "kubectl -n afk-cell-shared get pod buildkit-globex-7c9d-x2 --template {{.spec}}",
    "kubectl -n afk-cell-shared get pods -o yaml",
    "kubectl -n afk-cell-shared get pods -l app=buildkit -o json",
    "kubectl -n afk-cell-shared get pods --show-labels",
    "kubectl -n afk-cell-shared get all -o yaml",
    "kubectl -n afk-cell-shared events --for pod/buildkit-globex-7c9d-x2",
    // Flags as kubectl's pflag reads them: an attached shorthand value, a repeated flag (the last wins), a run of shorthands, a boolean's value.
    "kubectl -nshared-globex get pods",
    "kubectl -n=shared-globex get pods",
    "kubectl --namespace=shared-globex get pods",
    "kubectl -n afk logs buildkit-globex-7c9d-x2 -n afk-cell-shared",
    "kubectl -nafk-cell-shared logs buildkit-globex-7c9d-x2",
    "kubectl --context ctx-solo --context ctx-shared get pods -A",
    "kubectl get pods -Aw",
    "kubectl get pods --all-namespaces=true",
    "kubectl -nafk-cell-shared get pods -oyaml",
    "kubectl -nafk-cell-shared get pods --output=json",
    "helm list -nshared-globex",
    "helm list --namespace=shared-globex",
    "helm list -Aq",
    // A flag the guard doesn't know to take a value can't hide the pod after it: every word of logs and port-forward is judged.
    "kubectl -n afk-cell-shared logs --cache-dir afk-cell-agent-6d9f-abc12 buildkit-globex-7c9d-x2",
    "kubectl -n afk-cell-shared logs --tls-server-name afk-cell-agent-6d9f-abc12 buildkit-globex-7c9d-x2",
    "kubectl -n afk-cell-shared logs --some-new-flag afk-cell-agent-6d9f-abc12 buildkit-globex-7c9d-x2",
    "kubectl -n afk-cell-shared port-forward --cache-dir afk-cell-agent-6d9f-abc12 buildkit-globex-7c9d-x2 8080:80",
    "kubectl -n afk-cell-shared logs -f buildkit-globex-7c9d-x2",
    // A shorthand before the verb takes the next word as cobra finds the verb; logs then reads it as a boolean, and the word as a pod.
    "kubectl -n afk-cell-shared -p buildkit-globex-7c9d-x2 logs",
    "kubectl -n afk-cell-shared -f buildkit-globex-7c9d-x2 logs",
    "kubectl -p buildkit-globex-7c9d-x2 -n afk-cell-shared logs",
    "kubectl -n afk-cell-shared --follow buildkit-globex-7c9d-x2 logs",
    "kubectl -n afk-cell-shared -p afk-cell-agent-6d9f-abc12 logs",
    // A flag that would take another flag as its value is refused, not guessed.
    "kubectl -n afk get pods --cache-dir -n shared-globex",
    "kubectl get pods --some-bool -n shared-globex",
    "kubectl label pod web a=b -n afk --overwrite -n shared-globex",
  // A pod made since triage read the namespace.
    "kubectl -n afk-cell-shared logs buildkit-initech-1a2b-zz",
    // A context the guard can't read, or a cluster or credential set beside the command.
    "kubectl --kubeconfig ROOT/missing.json get pods",
    "KUBECONFIG=ROOT/empty.json kubectl get pods",
    "kubectl -s https://shared.invalid --token t get pods -n shared-globex",
    "kubectl --server=https://shared.invalid get pods",
    "kubectl --cluster c-shared -n afk get pods",
    "kubectl --user u -n afk get pods",
    "env -i kubectl get pods",
    // The kubeconfig changed before a kubectl in the same command.
    "export KUBECONFIG=/tmp/other; kubectl -n afk get pods",
    "unset KUBECONFIG && kubectl -n afk get pods",
    "KUBECONFIG=/tmp/other; kubectl -n afk get pods",
    "export HOME=/tmp; kubectl -n afk get pods",
    ". ./env.sh && kubectl -n afk get pods",
    "az aks get-credentials -g rg -n c && kubectl -n afk get pods",
    "aws eks update-kubeconfig --name c; kubectl -n afk get pods",
    "gcloud container clusters get-credentials c && helm list -n afk",
    // Changing the current context.
    "kubectl config use-context ctx-solo",
    "kubectl config set-context --current --namespace afk",
    "kubectl config rename-context alias other",
];

// What it leaves to the settings there.
const SHARED_ALLOWED = [
    // No --context and no -n: the current context is the shared cell's, in default, which is the operator's.
    "kubectl get nodes",
    "kubectl describe nodes",
    "kubectl top nodes",
    "kubectl get --raw /api/v1/nodes",
    "kubectl get --raw /readyz",
    "kubectl -n afk get pods -o wide",
    "kubectl -n afk get clusters.postgresql.cnpg.io afk-pg -o yaml",
    "kubectl -n kube-system get events --field-selector type=Warning",
    "kubectl -n shared-acme get pods -o yaml",
    "kubectl -n shared-acme-sessions get sandboxes.agents.x-k8s.io",
    "kubectl get --raw /api/v1/namespaces/shared-acme/pods",
    "helm list -n shared-acme",
    // A listing of the cell's own namespace, other clients' pod names and all.
    "kubectl -n afk-cell-shared get pods",
    "kubectl -n afk-cell-shared get pods -o wide",
    "kubectl -n afk-cell-shared get pods -o name",
    "kubectl -n afk-cell-shared get resourcequota -o yaml",
    "kubectl -nafk-cell-shared get pods",
    "kubectl -n shared-globex -n afk get pods",
    "kubectl get pods -A --all-namespaces=false",
    "helm list -nshared-acme",
    // The operator's own and an own client's pods there, by name and by workload.
    "kubectl -n afk-cell-shared logs deploy/afk-cell-agent",
    "kubectl -n afk-cell-shared logs -f deploy/afk-cell-agent",
    "kubectl -n afk-cell-shared logs -p afk-cell-agent-6d9f-abc12",
    "kubectl -n afk-cell-shared logs --tail 50 -c agent afk-cell-agent-6d9f-abc12",
    "kubectl -n afk-cell-shared logs --tail=-1 afk-cell-agent-6d9f-abc12",
    "kubectl get --raw /api/v1/namespaces/shared-acme//pods",
    "kubectl -n afk-cell-shared describe pod afk-cell-agent-6d9f-abc12",
    "kubectl -n afk-cell-shared get pod buildkit-acme-5b8c-q1 -o yaml",
    // Another cluster's context, through --context, --kubeconfig and a KUBECONFIG word.
    "kubectl --context ctx-solo get pods -A",
    "kubectl --kubeconfig ROOT/other.json get pods -A",
    "KUBECONFIG=ROOT/other.json kubectl get pods -A",
    // A colon-separated KUBECONFIG: the first file to set current-context wins.
    "KUBECONFIG=ROOT/other.json:ROOT/home/.kube/config kubectl get pods -A",
    "kubectl version --client",
    "kubectl config get-contexts",
    "kubectl -n afk get pods; export KUBECONFIG=/tmp/other",
];

describe("the laptop kit's hook on a shared cell", () => {
  it("refuses what the Security standard keeps from the kit on a shared cell's context", () => {
    const { root, env } = sharedInstallation();
    const commands = SHARED_REFUSED.map((c) => c.replaceAll("ROOT", root));
    judgeAll(commands, env).forEach((v, i) => expect(v, commands[i]).toMatchObject({ decision: "deny" }));
  });

  it("leaves nodes, the operator's namespaces, own clients' and a listing of the cell's own namespace to the settings", () => {
    const { root, env } = sharedInstallation();
    const commands = SHARED_ALLOWED.map((c) => c.replaceAll("ROOT", root));
    judgeAll(commands, env).forEach((v, i) => expect(v, commands[i]).toEqual({ decision: null, reason: null }));
    // A port-forward to the operator's own pod asks, as everywhere, past its ports.
    expect(judge("kubectl -n afk-cell-shared port-forward pod/afk-cell-agent-6d9f-abc12 8080:80 :9090", env)).toMatchObject({ decision: "ask" });
    // The same colon list the other way round lands on the shared cell's context.
    expect(judge(`KUBECONFIG=${root}/home/.kube/config:${root}/other.json kubectl get pods -A`, env)).toMatchObject({ decision: "deny" });
    expect(judge(`KUBECONFIG=${root}/empty.json:${root}/home/.kube/config kubectl get pods -A`, env)).toMatchObject({ decision: "deny" });
  });

  it("refuses a shared cell's namespaced reads while triage's file is missing, or stamped with another map", () => {
    const missing = sharedInstallation({ reads: false });
    expect(judge("kubectl -n afk get pods", missing.env)).toMatchObject({ decision: "deny", reason: expect.stringContaining("triage.py") });
    expect(judge("kubectl get nodes", missing.env)).toMatchObject({ decision: "deny" });
    expect(judge("kubectl --context ctx-solo -n x get pods", missing.env)).toEqual({ decision: null, reason: null });
    const stale = sharedInstallation();
    writeFileSync(
      path.join(stale.root, "breakglass/map.env"),
      'OWN_CELLS="solo"\nCLIENTS_shared="acme-id"\nAGREEMENT_shared__globex_id="7e1f0c2a-9b3d-4c5e-8f60-1a2b3c4d5e6f 2026-11-27 Globex"\n',
    );
    expect(judge("kubectl -n afk get pods", stale.env)).toMatchObject({ decision: "deny", reason: expect.stringContaining("triage.py") });
  });

  it("judges nothing new where the map names no shared cell", () => {
    const { root, env } = sharedInstallation();
    writeFileSync(path.join(root, "breakglass/map.env"), 'OWN_CELLS="solo shared"\n');
    const commands = ["kubectl get pods -A", "kubectl -n shared-globex logs web-1", "export KUBECONFIG=/x; kubectl get pods", "kubectl --cluster c --user u get pods"];
    judgeAll(commands, env).forEach((v, i) => expect(v, commands[i]).toEqual({ decision: null, reason: null }));
  });
});
