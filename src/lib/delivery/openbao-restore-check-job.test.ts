import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { hubTree } from "./cluster-base-tree.fixture";

/**
 * OpenBao's weekly restore check on an Azure hub (AFK-5749): CronJob
 * openbao-restore-check (deploy/hub/openbao/restore-check.yaml), which
 * restore_check_job.py runs in a pod of its own in namespace openbao, under
 * the Security lead's terms for it.
 */
const ROOT = path.join(__dirname, "../../..");
const JOB = path.join(ROOT, "deploy/hub/openbao/restore_check_job.py");
const MANIFEST = path.join(ROOT, "deploy/hub/openbao/restore-check.yaml");

const HUB_HCL = `ui = false
listener "tcp" {
  tls_cert_file = "/openbao/userconfig/openbao-tls/tls.crt"
  address = "[::]:8200"
}
storage "raft" {
  path = "/openbao/data"
  node_id = "openbao-0"
}
plugin_directory = "/openbao/data/plugins"
plugin "kms" "azurekeyvault" {
  image = "registry.example.com/kms-plugin:v1@sha256:0000"
  env = [
    "AZURE_CLIENT_ID=client",
  ]
}
seal "azurekeyvault" {
  tenant_id   = "tenant"
  client_id   = "client"
  auth_method = "workload_identity"
  vault_name  = "vault"
  key_name    = "openbao-seal"
}
api_addr = "https://openbao.openbao.svc.cluster.local:8200"
`;

// The check's main(), with the throwaway and the backup store stood in.
// `bao` sets how the throwaway answers: already initialised, sealed after the
// restore, still taking its own root token, or refusing the snapshot.
interface Bao {
  initialised?: boolean;
  sealedAfter?: boolean;
  keepsToken?: boolean;
  refuses?: boolean;
}

const HARNESS = String.raw`import importlib.util, json, sys
path, bao = sys.argv[1], json.loads(sys.argv[2])
spec = importlib.util.spec_from_file_location("restore_check_job", path); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
calls, state = [], {"init": bool(bao.get("initialised")), "restored": False}
def fake(method, p, token=None, body=None, data=None):
    calls.append(f"{method} {p}" + (" root" if token == "root-in-memory" else ""))
    if p == "sys/seal-status":
        return 200, {"initialized": state["init"], "sealed": state["restored"] and bool(bao.get("sealedAfter")), "type": "azurekeyvault"}
    if p == "sys/init":
        state["init"] = True; return 200, {"root_token": "root-in-memory", "recovery_keys_b64": ["rk-secret"]}
    if p == "sys/health": return 200, {}
    if p == "sys/storage/raft/snapshot-force":
        if bao.get("refuses"): return 400, None
        state["restored"] = True; return 204, {}
    if p == "auth/token/lookup-self": return (200, {}) if bao.get("keepsToken") or not state["restored"] else (403, None)
    return 404, None
m.bao = fake
m.newest_snapshot = lambda: (calls.append("fetch the newest"), ("acct/c/openbao-example/20261125T023000Z.snap", b"SNAP"))[1]
m.time.sleep = lambda s: None
m.DEADLINE = 0
exit = None
try:
    m.main(["restore_check_job.py", "check"])
except SystemExit as e:
    exit = str(e) if e.code not in (None, 0) else None
print(json.dumps({"calls": calls, "exit": exit}))`;

function check(bao: Bao = {}) {
  const r = spawnSync("python3", ["-I", "-c", HARNESS, JOB, JSON.stringify(bao)], { encoding: "utf8", cwd: tmpdir() });
  if (r.status !== 0) throw new Error(r.stderr);
  const lines = r.stdout.trim().split("\n");
  return { ...(JSON.parse(lines.at(-1)!) as { calls: string[]; exit: string | null }), out: lines.slice(0, -1).join("\n") };
}

const dir = mkdtempSync(path.join(tmpdir(), "openbao-restore-check-job-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("restore_check_job.py restores the newest snapshot into its pod's throwaway (AFK-5749)", () => {
  it("initialises, restores, reads only status back and prints neither key nor token", () => {
    const r = check();
    expect(r.exit).toBeNull();
    expect(r.calls).toEqual([
      "GET sys/seal-status",
      "PUT sys/init",
      "GET sys/seal-status",
      "GET sys/health",
      "fetch the newest",
      "POST sys/storage/raft/snapshot-force root",
      "GET sys/seal-status",
      "GET sys/health",
      "GET sys/health",
      "GET auth/token/lookup-self root",
    ]);
    expect(r.out).not.toMatch(/root-in-memory|rk-secret/);
    expect(r.out.split("\n").at(-1)).toBe(
      "✓ restored acct/c/openbao-example/20261125T023000Z.snap (4 bytes) into a throwaway OpenBao: initialized True, sealed False on its azurekeyvault seal, sys/health 200, its own token gone with its store",
    );
  });

  it.each([
    ["is already initialised, so isn't this run's", { initialised: true }, /already initialised, so it isn't this run's: nothing restored/],
    ["can't open the snapshot through the hub's seal", { refuses: true }, /snapshot-force answered 400: the hub's seal didn't open/],
    ["stays sealed after the restore", { sealedAfter: true }, /still sealed 0 s on: initialized True, sealed True/],
    ["still takes its own root token", { keepsToken: true }, /own root token answered 200, not 403/],
  ])("fails where the throwaway %s", (_, bao, why) => {
    const r = check(bao);
    expect(r.exit).toMatch(why);
    expect(r.out).not.toMatch(/root-in-memory|rk-secret/);
  });

  it("gives the throwaway the hub's seal and plugin, its own raft and a loopback listener", () => {
    const hub = path.join(dir, "hub.hcl");
    const out = path.join(dir, "config.hcl");
    writeFileSync(hub, HUB_HCL);
    const r = spawnSync("python3", ["-I", JOB, "config", hub, out], { encoding: "utf8", cwd: dir });
    expect(r.status, r.stderr).toBe(0);
    const config = readFileSync(out, "utf8");
    expect(config).toContain('seal "azurekeyvault" {\n  tenant_id   = "tenant"');
    expect(config).toContain('plugin "kms" "azurekeyvault" {');
    expect(config).toContain('node_id = "openbao-restore-check"');
    expect(config).toContain('address = "127.0.0.1:8200"');
    expect(config).not.toMatch(/openbao-0|tls_cert_file|\[::\]/);
  });
});

const docs = (text: string) => parseAllDocuments(text).map((d) => d.toJS() as Record<string, any>);

describe("CronJob openbao-restore-check keeps the Security lead's terms (AFK-5749)", () => {
  const all = docs(readFileSync(MANIFEST, "utf8"));
  const cron = all.find((d) => d.kind === "CronJob")!;
  const job = cron.spec.jobTemplate.spec;
  const pod = job.template.spec;
  const every = [...pod.initContainers, ...pod.containers];

  it("runs weekly in namespace openbao as openbao/openbao, with no Kubernetes token", () => {
    expect(cron.metadata.namespace).toBe("openbao");
    expect(cron.spec.schedule).toBe("30 3 * * 3");
    expect(pod.serviceAccountName).toBe("openbao");
    expect(pod.automountServiceAccountToken).toBe(false);
    // No projected token at all, so none meant for the hub's OpenBao.
    expect(JSON.stringify(pod.volumes)).not.toMatch(/serviceAccountToken|projected/);
  });

  it("shares no process namespace and carries none of openbao-0's labels but the workload identity's", () => {
    expect(pod.shareProcessNamespace).toBeUndefined();
    expect(job.template.metadata.labels).toEqual({ "app.kubernetes.io/name": "openbao-restore-check", "azure.workload.identity/use": "true" });
  });

  it("runs the throwaway as a native sidecar of openbao-0's image, which ends with the check", () => {
    const server = pod.initContainers.find((c: { name: string }) => c.name === "openbao");
    expect(server.restartPolicy).toBe("Always");
    expect(server.image).toBe("__IMAGE__");
    expect(pod.initContainers.map((c: { name: string }) => c.name)).toEqual(["config", "openbao"]);
    expect(pod.containers.map((c: { name: string }) => c.name)).toEqual(["check"]);
  });

  it("runs every container non-root, unprivileged, with nothing written outside its own volumes", () => {
    expect(pod.securityContext).toMatchObject({ runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } });
    for (const c of every) {
      expect(c.securityContext).toMatchObject({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } });
    }
  });

  it("leaves nothing past a run, failed or not", () => {
    expect(cron.spec.concurrencyPolicy).toBe("Forbid");
    expect(job.backoffLimit).toBe(0);
    expect(job.activeDeadlineSeconds).toBeGreaterThan(0);
    expect(job.ttlSecondsAfterFinished).toBeLessThanOrEqual(600);
    expect(pod.restartPolicy).toBe("Never");
    const data = pod.volumes.find((v: { name: string }) => v.name === "data");
    expect(data.emptyDir).toBeDefined();
  });

  it("carries no literal credential, only the store's names", () => {
    const env = pod.containers[0].env.map((e: { name: string; value?: string; valueFrom?: unknown }) => [e.name, e.valueFrom ? "valueFrom" : e.value]);
    expect(env).toEqual([
      ["AFK_SNAPSHOT_ACCOUNT", "__ACCOUNT__"],
      ["AFK_SNAPSHOT_CONTAINER", "__CONTAINER__"],
      ["AFK_SNAPSHOT_PREFIX", "__PREFIX__"],
      ["AFK_SNAPSHOT_SCRIPT_DIR", "/opt/snapshot"],
      ["PYTHONDONTWRITEBYTECODE", "1"],
    ]);
    expect(JSON.stringify(pod)).not.toMatch(/secretKeyRef|secret:/);
  });

  it("admits no ingress, and sends only to DNS and the hosts the check needs, on 443", () => {
    const np = all.find((d) => d.kind === "NetworkPolicy")!;
    expect(np.spec.podSelector.matchLabels).toEqual({ "app.kubernetes.io/name": "openbao-restore-check" });
    expect(np.spec.policyTypes).toEqual(["Ingress"]);
    expect(np.spec.ingress).toBeUndefined();
    const cnp = all.find((d) => d.kind === "CiliumNetworkPolicy")!;
    expect(cnp.spec.endpointSelector.matchLabels).toEqual({ "app.kubernetes.io/name": "openbao-restore-check" });
    expect(cnp.spec.ingress).toBeUndefined();
    const [dns, hosts] = cnp.spec.egress;
    expect(dns.toEndpoints[0].matchLabels).toEqual({ "k8s:io.kubernetes.pod.namespace": "kube-system", "k8s:k8s-app": "kube-dns" });
    expect(hosts.toFQDNs.map((f: { matchName: string }) => f.matchName)).toEqual([
      "login.microsoftonline.com",
      "__VAULT_HOST__",
      "__BLOB_HOST__",
      "ghcr.io",
      "pkg-containers.githubusercontent.com",
    ]);
    expect(hosts.toPorts).toEqual([{ ports: [{ port: "443", protocol: "TCP" }] }]);
    expect(cnp.spec.egress).toHaveLength(2);
  });
});

describe("install.sh delivers the check to an Azure hub alone (AFK-5749)", () => {
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "helm"),
    `#!/usr/bin/env bash
while [ "$1" = --kube-context ]; do shift 2; done
case "$*" in
  *server-statefulset.yaml*)
    mem=256Mi; size=2Gi
    for a in "$@"; do case "$a" in server.resources.limits.memory=*) mem=\${a#*=} ;; server.dataStorage.size=*) size=\${a#*=} ;; esac; done
    printf 'kind: StatefulSet\\nspec:\\n  template:\\n    spec:\\n      containers:\\n        - name: openbao\\n          image: "quay.io/openbao/openbao:2.7.1@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"\\n          resources:\\n            limits:\\n              memory: %s\\n  volumeClaimTemplates:\\n    - metadata:\\n        name: data\\n      spec:\\n        resources:\\n          requests:\\n            storage: %s\\n' "$mem" "$size" ;;
  template*) printf 'apiVersion: v1\\nkind: ConfigMap\\nmetadata:\\n  name: %s\\n' "$2" ;;
esac
exit 0
`,
  );
  writeFileSync(
    path.join(bin, "kubectl"),
    `#!/usr/bin/env bash
case "$*" in
  *"get secret afk-internal-ca"*) echo 'Error from server (NotFound): secrets "afk-internal-ca" not found' >&2; exit 1 ;;
  *"create configmap"*) printf 'apiVersion: v1\\nkind: ConfigMap\\nmetadata:\\n  name: %s\\n  namespace: openbao\\n' "$7" ;;
esac
exit 0
`,
  );
  for (const f of ["helm", "kubectl"]) chmodSync(path.join(bin, f), 0o755);
  const inst = path.join(dir, "hub");
  mkdirSync(inst);
  writeFileSync(path.join(inst, "values.yaml"), "name: fixture\n");
  // A tree of install.sh's own, whose sources list names a fixture OpenBao chart (AFK-14803).
  const hub = hubTree(path.join(dir, "install-tree"));

  /** What install.sh's diff mode prints, on its stdout, of the check's objects. */
  const delivered = (env: Record<string, string>) => {
    writeFileSync(
      path.join(inst, "hub.env"),
      Object.entries({ AFK_KUBE_CONTEXT: "afk-fixture", AFK_HUB_VALUES: "values.yaml", ...env })
        .map(([k, v]) => `${k}=${v}`)
        .join("\n"),
    );
    const r = spawnSync("bash", [hub.install, inst], {
      encoding: "utf8",
      cwd: dir,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...hub.env, AFK_DELIVERY_MODE: "diff" },
    });
    expect(r.status, r.stderr).toBe(0);
    const blocks = r.stdout.split(/^### .*$/m).slice(1);
    return blocks.flatMap((b) => docs(b)).filter((d) => d?.metadata?.namespace === "openbao" && String(d.metadata.name).startsWith("openbao-restore-check"));
  };

  it("fills in openbao-0's image and the store's and the Key Vault's hosts on azure", () => {
    const got = delivered({ AFK_TENANT_ID: "tenant", AFK_OPENBAO_CLIENT_ID: "client", AFK_KEY_VAULT: "fixture-kv", AFK_SNAPSHOT_ACCOUNT: "fixtureacct", AFK_SNAPSHOT_CONTAINER: "backups", AFK_SNAPSHOT_PREFIX: "openbao-fixture/" });
    expect(got.map((d) => d.kind).sort()).toEqual(["CiliumNetworkPolicy", "ConfigMap", "CronJob", "NetworkPolicy"]);
    const text = JSON.stringify(got);
    expect(text).not.toMatch(/__[A-Z_]+__/);
    const pod = got.find((d) => d.kind === "CronJob")!.spec.jobTemplate.spec.template.spec;
    expect(pod.initContainers[1].image).toBe("quay.io/openbao/openbao:2.7.1@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
    expect(pod.containers[0].env.slice(0, 3).map((e: { value: string }) => e.value)).toEqual(["fixtureacct", "backups", "openbao-fixture/"]);
    const fqdns = got.find((d) => d.kind === "CiliumNetworkPolicy")!.spec.egress[1].toFQDNs.map((f: { matchName: string }) => f.matchName);
    expect(fqdns).toContain("fixture-kv.vault.azure.net");
    expect(fqdns).toContain("fixtureacct.blob.core.windows.net");
  });

  it("sizes the throwaway as openbao-0, following hub.env's AFK_OPENBAO_MEMORY and AFK_OPENBAO_STORAGE", () => {
    const azure = { AFK_TENANT_ID: "tenant", AFK_OPENBAO_CLIENT_ID: "client", AFK_KEY_VAULT: "fixture-kv", AFK_SNAPSHOT_ACCOUNT: "fixtureacct", AFK_SNAPSHOT_CONTAINER: "backups", AFK_SNAPSHOT_PREFIX: "openbao-fixture/" };
    const sizes = (env: Record<string, string>) => {
      const pod = delivered(env).find((d) => d.kind === "CronJob")!.spec.jobTemplate.spec.template.spec;
      const server = pod.initContainers[1].resources;
      return {
        server: [server.requests.memory, server.limits.memory],
        check: pod.containers[0].resources.limits.memory,
        data: pod.volumes.find((v: { name: string }) => v.name === "data").emptyDir.sizeLimit,
      };
    };
    expect(sizes(azure)).toEqual({ server: ["256Mi", "256Mi"], check: "256Mi", data: "2Gi" });
    expect(sizes({ ...azure, AFK_OPENBAO_MEMORY: "512Mi", AFK_OPENBAO_STORAGE: "4Gi" })).toEqual({ server: ["512Mi", "512Mi"], check: "512Mi", data: "4Gi" });
  });

  it("delivers none on aws, whose hub proves its snapshots by restore-check.py", () => {
    expect(delivered({ AFK_CLOUD: "aws", AFK_OPENBAO_KMS_KEY_ID: "key-id", AFK_AWS_REGION: "eu-west-2", AFK_SNAPSHOT_BUCKET: "b", AFK_SNAPSHOT_PREFIX: "p" })).toEqual([]);
  });
});

describe("the restore drill judges the check from its CronJob's times alone (AFK-5749)", () => {
  const DRILL = path.join(ROOT, "deploy/hub/restore-drill.sh");
  // Times from the clock the script's jq reads, `date`'s, never this process's Date, which a moved clock moves.
  const realNow = () => Number(spawnSync("date", ["+%s"], { encoding: "utf8", cwd: dir }).stdout.trim()) * 1000;
  const ago = (hours: number) => new Date(realNow() - hours * 3600_000).toISOString().replace(/\.\d+Z$/, "Z");
  const drillDir = path.join(dir, "drill");
  mkdirSync(path.join(drillDir, "bin"), { recursive: true });
  mkdirSync(path.join(drillDir, "hub"));
  writeFileSync(path.join(drillDir, "hub/hub.env"), "AFK_KUBE_CONTEXT=afk-fixture\nAFK_RESTORE_DRILL_CLIENT_ID=11111111-1111-1111-1111-111111111111\n");
  // Answers only the check's CronJob; afk-pg reads nothing, so the drill stops there.
  writeFileSync(
    path.join(drillDir, "bin/kubectl"),
    `#!/bin/sh
echo "$*" >> "${drillDir}/calls.log"
case "$*" in
  *"-n openbao get cronjob openbao-restore-check"*) cat "${drillDir}/cron.json" ;;
esac
exit 0
`,
  );
  chmodSync(path.join(drillDir, "bin/kubectl"), 0o755);

  const drill = (cron: object | null) => {
    writeFileSync(path.join(drillDir, "cron.json"), cron ? JSON.stringify(cron) : "");
    writeFileSync(path.join(drillDir, "calls.log"), "");
    const r = spawnSync("bash", [DRILL, path.join(drillDir, "hub")], { encoding: "utf8", cwd: drillDir, env: { ...process.env, PATH: `${path.join(drillDir, "bin")}:${process.env.PATH}` } });
    const line = r.stdout.split("\n").find((l) => /OpenBao/.test(l));
    return { line, calls: readFileSync(path.join(drillDir, "calls.log"), "utf8") };
  };
  const cron = (made: number, ran?: number, ok?: number) => ({
    metadata: { creationTimestamp: ago(made) },
    status: { ...(ran === undefined ? {} : { lastScheduleTime: ago(ran) }), ...(ok === undefined ? {} : { lastSuccessfulTime: ago(ok) }) },
  });

  it("reports the latest success, reading nothing in openbao but that CronJob", () => {
    const r = drill(cron(500, 30, 29.9));
    expect(r.line).toMatch(/^OpenBao: the restore check restored the newest snapshot into a throwaway, unsealed, at \d{4}-/);
    expect(r.calls.split("\n").filter((c) => c.includes("-n openbao"))).toEqual([
      "--context afk-fixture -n openbao get cronjob openbao-restore-check --ignore-not-found -o json",
    ]);
  });

  it.each([
    ["no check on the hub", null, /^OpenBao: no restore check on this hub$/],
    ["a check not yet due", cron(48), /^OpenBao: the restore check, made .*, isn't due yet$/],
    ["a run still inside its deadline, on the success before it", cron(500, 0.2, 168), /^OpenBao: the restore check restored the newest snapshot/],
  ])("passes %s", (_, c, line) => {
    expect(drill(c).line).toMatch(line);
  });

  it.each([
    ["the latest run never succeeded", cron(500, 2, 170), /^OpenBao's restore check run scheduled at .* never succeeded \(its last success was at .*\)$/],
    ["no run ever succeeded", cron(500, 2), /^OpenBao's restore check run scheduled at .* never succeeded$/],
    ["a check over 8 days old that never ran", cron(200), /^OpenBao's restore check, made .*, has never succeeded$/],
    ["a last success over 8 days old", cron(500, 200, 199.9), /^OpenBao's restore check last succeeded at .*, over 8 days ago$/],
  ])("fails where %s", (_, c, line) => {
    expect(drill(c).line).toMatch(line);
  });
});
