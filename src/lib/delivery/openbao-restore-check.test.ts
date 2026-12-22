import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const CHECK = path.join(__dirname, "../../../deploy/hub/openbao/restore-check.py");

// restore-check.py's main() (AFK-5551), with kubectl, the throwaway OpenBao
// and its port-forward stood in. `bao` sets how the throwaway answers: sealed
// after the restore, or still taking its own root token.
interface Bao {
  sealedAfter?: boolean;
  keepsToken?: boolean;
  hcl?: string;
  hubChanges?: boolean;
  initialised?: boolean;
  cron?: Record<string, string>;
}

const HUB_HCL = `ui = false
listener "tcp" {
  tls_cert_file = "/openbao/userconfig/openbao-tls/tls.crt"
  address = "[::]:8200"
}
storage "raft" {
  path = "/openbao/data"
  node_id = "openbao-0"
}
plugin "kms" "awskms" {
  image = "registry.example.com/kms-plugin:v1@sha256:0000"
  env = [
    "AWS_REGION=eu-west-2",
  ]
}
seal "awskms" {
  region     = "eu-west-2"
  kms_key_id = "alias/example-seal"
}
api_addr = "https://openbao.openbao.svc.cluster.local:8200"
`;

const HARNESS = String.raw`import importlib.util, json, os, subprocess, sys
path, extra, bao = sys.argv[1], json.loads(sys.argv[2]), json.loads(sys.argv[3])
sys.argv = [path, "--context", "afk-example", *extra]
os.environ["KUBECONFIG"] = "/dev/null"
spec = importlib.util.spec_from_file_location("restore_check", path); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
calls, applied, targets, state = [], [], [], {"init": bool(bao.get("initialised")), "restored": False, "sealed": False, "pods": 0}
hub = {"metadata": {"uid": "u-0", "labels": {"app.kubernetes.io/name": "openbao", "component": "server"}},
       "spec": {"securityContext": {"runAsUser": 100, "fsGroup": 1000}, "containers": [{"image": "openbao:2.7.1", "securityContext": {"allowPrivilegeEscalation": False}}]},
       "status": {"containerStatuses": [{"restartCount": 0}]}}
def kubectl(*args, input=None, check=True):
    a = " ".join(args)
    if args[:2] == ("apply", "-f"):
        obj = json.loads(input); applied.append(obj); calls.append(f"apply {obj['kind']} {obj['metadata']['name']}")
        return ""
    if "get pod openbao-0" in a:
        state["pods"] += 1
        h = json.loads(json.dumps(hub))
        if bao.get("hubChanges") and state["pods"] > 1: h["status"]["containerStatuses"][0]["restartCount"] = 1
        return json.dumps(h)
    if "get configmap openbao-config" in a:
        return json.dumps({"data": {"extraconfig-from-values.hcl": bao["hcl"]}})
    if args[2:4] == ("delete", "pod"): calls.append("delete pod " + args[4])
    if args[2:4] == ("delete", "configmap"): calls.append("delete configmap " + args[4])
    return ""
def run(cmd, input=None, capture_output=False, **kw):
    if "exec" in cmd: calls.append("restart container"); state["sealed"] = False
    return subprocess.CompletedProcess(cmd, 0, b"", b"")
class Forward:
    addr = "http://bao"
    def open(self, deadline=None):
        targets.append(f"forward {m.restore.NS}/{m.restore.POD}")
        return {"initialized": state["init"], "sealed": state["sealed"], "type": "awskms"}
    def close(self): pass
def call(addr, method, p, token=None, body=None, ok404=False):
    calls.append(f"bao {method} {p}" + (" root" if token == "root-in-memory" else ""))
    if p == "sys/init": state["init"] = True; return {"root_token": "root-in-memory", "recovery_keys_base64": ["rk"]}
    if p == "auth/token/lookup-self" and state["restored"] and not bao.get("keepsToken"): raise SystemExit("✗ GET auth/token/lookup-self: HTTP 403 permission denied")
    return {}
def force_restore(addr, root, data):
    targets.append(f"force_restore {m.restore.NS}/{m.restore.POD}")
    calls.append(f"force_restore {data.decode()}"); state["restored"] = True; state["sealed"] = bool(bao.get("sealedAfter"))
m.kubectl, m.subprocess.run, m.restore.Forward, m.cells.call = kubectl, run, Forward, call
def snapshot():
    calls.append("fetch the newest"); return b"SNAP", "s3://bucket/openbao-example/20261109T023000Z.snap"
m.restore.force_restore, m.restore.snapshot = force_restore, snapshot
m.restore.cron_env = lambda: bao.get("cron", {"AFK_SNAPSHOT_BUCKET": "bucket", "AFK_SNAPSHOT_PREFIX": "openbao-example/"})
m.restore.wait_active = lambda addr: calls.append("health 200")
m.health = lambda addr: 200
m.time.sleep = lambda s: None
exit = None
try:
    m.main()
except SystemExit as e:
    exit = str(e) if e.code not in (None, 0) else None
print(json.dumps({"calls": calls, "exit": exit, "applied": applied, "targets": sorted(set(targets))}))`;

function check(bao: Bao = {}, extra: string[] = []) {
  const r = spawnSync("python3", ["-I", "-c", HARNESS, CHECK, JSON.stringify(extra), JSON.stringify({ hcl: HUB_HCL, ...bao })], { encoding: "utf8", cwd: tmpdir() });
  if (r.status !== 0) throw new Error(r.stderr);
  const lines = r.stdout.trim().split("\n");
  return { ...(JSON.parse(lines.at(-1)!) as { calls: string[]; exit: string | null; applied: Record<string, any>[]; targets: string[] }), out: lines.slice(0, -1).join("\n") };
}

describe("restore-check.py proves a snapshot in a throwaway OpenBao (AFK-5551)", () => {
  it("restores the newest snapshot into the throwaway, reads it back and removes it, never naming the root token", () => {
    const r = check();
    expect(r.exit).toBeNull();
    expect(r.calls).toEqual([
      "delete pod openbao-restore-check",
      "delete configmap openbao-restore-check",
      "apply ConfigMap openbao-restore-check",
      "apply Pod openbao-restore-check",
      "bao PUT sys/init",
      "health 200",
      "fetch the newest",
      "force_restore SNAP",
      "health 200",
      "bao GET sys/seal-status",
      "bao GET auth/token/lookup-self root",
      "delete pod openbao-restore-check",
      "delete configmap openbao-restore-check",
    ]);
    // Every port-forward and the force-restore reach the throwaway, never openbao-0.
    expect(r.targets).toEqual(["force_restore openbao/openbao-restore-check", "forward openbao/openbao-restore-check"]);
    expect(r.out).not.toContain("root-in-memory");
    expect(r.out).not.toContain("rk");
    expect(r.out.split("\n").at(-1)).toMatch(/^✓ restored s3:\/\/bucket\/openbao-example\/20261109T023000Z\.snap \(4 bytes\) into a throwaway OpenBao: unsealed by its awskms seal, sys\/health 200/);
  });

  it("gives the throwaway the hub's seal and plugin, its own raft and a loopback listener, and none of openbao-0's labels", () => {
    const { applied } = check();
    const config = applied.find((o) => o.kind === "ConfigMap")!.data["config.hcl"] as string;
    expect(config).toContain('seal "awskms" {\n  region     = "eu-west-2"\n  kms_key_id = "alias/example-seal"\n}');
    expect(config).toContain('plugin "kms" "awskms" {');
    expect(config).toContain('node_id = "openbao-restore-check"');
    expect(config).toContain('address = "127.0.0.1:8200"');
    expect(config).not.toMatch(/openbao-0|tls_cert_file|\[::\]/);
    const pod = applied.find((o) => o.kind === "Pod")!;
    expect(pod.metadata.labels).toEqual({ "app.kubernetes.io/name": "openbao-restore-check" });
    expect(pod.spec.serviceAccountName).toBe("openbao");
    expect(pod.spec.volumes.find((v: { name: string }) => v.name === "data")).toEqual({ name: "data", emptyDir: {} });
  });

  it("starts the container again in the same Pod where the restore leaves it sealed", () => {
    const r = check({ sealedAfter: true });
    expect(r.exit).toBeNull();
    expect(r.calls.indexOf("restart container")).toBeGreaterThan(r.calls.indexOf("force_restore SNAP"));
  });

  it("fails where the throwaway still takes its own token, and removes it all the same", () => {
    const r = check({ keepsToken: true });
    expect(r.exit).toMatch(/still takes its own root token/);
    expect(r.calls.at(-3)).toBe("bao POST auth/token/revoke-self root");
    expect(r.calls.slice(-2)).toEqual(["delete pod openbao-restore-check", "delete configmap openbao-restore-check"]);
  });

  it("refuses a hub with no auto-unseal seal before it makes anything", () => {
    const r = check({ hcl: 'storage "raft" {\n  path = "/openbao/data"\n}\n' });
    expect(r.exit).toMatch(/names 0 seal blocks/);
    expect(r.calls).toEqual([]);
  });

  it("fails where openbao-0 restarted during the run", () => {
    const r = check({ hubChanges: true });
    expect(r.exit).toMatch(/openbao-0 changed during the run/);
  });

  it("refuses an instance already initialised, so not its own, with nothing fetched or restored, and removes what it made", () => {
    const r = check({ initialised: true });
    expect(r.exit).toMatch(/is already initialised, so it isn't this run's: nothing restored/);
    expect(r.calls.some((c) => c === "bao PUT sys/init" || c.startsWith("fetch") || c.startsWith("force_restore"))).toBe(false);
    expect(r.calls.slice(-2)).toEqual(["delete pod openbao-restore-check", "delete configmap openbao-restore-check"]);
  });

  it("refuses a hub whose snapshots aren't in an S3 bucket of its own before it makes anything", () => {
    const r = check({ cron: { AFK_SNAPSHOT_ACCOUNT: "acct", AFK_SNAPSHOT_CONTAINER: "c" } });
    expect(r.exit).toMatch(/names no S3 bucket, so it isn't a hub on EKS/);
    expect(r.calls).toEqual([]);
  });
});
