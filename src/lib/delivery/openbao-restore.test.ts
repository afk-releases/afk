import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const RESTORE = path.join(__dirname, "../../../deploy/hub/openbao/restore.py");

// restore.py's main() on AKS at the switch (AFK-3356), with kubectl, the hub's
// OpenBao and its port-forward stood in. The M5's cluster (context colima)
// answers its moved mark from `mark`, and runs a snapshot Job whose log is
// `log`. The run stops at force_restore, so each call up to there is recorded.
interface M5 {
  table?: boolean;
  mark?: string | null;
  jobState?: string;
  log?: string;
}

const HARNESS = String.raw`import importlib.util, json, subprocess, sys
path, extra, m5 = sys.argv[1], json.loads(sys.argv[2]), json.loads(sys.argv[3])
sys.argv = [path, "--context", "afk-example", *extra]
spec = importlib.util.spec_from_file_location("restore", path); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
calls, pod = [], {}
cron = {"spec": {"jobTemplate": {"spec": {"template": {"spec": {"containers": [{"env": [
    {"name": "AFK_SNAPSHOT_ACCOUNT", "value": "acct"}, {"name": "AFK_SNAPSHOT_CONTAINER", "value": "c"}]}]}}}}}}
def run(cmd, input=None, capture_output=False, **kw):
    if cmd[:3] == ["kubectl", "--context", "colima"]:
        a, out = cmd[3:], ""
        if "psql" in a:
            sql = a[-1]
            calls.append("m5 psql " + ("to_regclass" if "to_regclass" in sql else "board_moved"))
            # The real board is database afk's schema public, so only that name finds the mark.
            if "to_regclass" in sql:
                out = "t" if m5.get("table", True) and "to_regclass('public.board_moved')" in sql else "f"
            else:
                out = (m5.get("mark") or "") if "FROM public.board_moved" in sql else ""
        elif "currentPrimary" in " ".join(a):
            out = "afk-pg-1"
        elif a[2:4] == ["create", "job"]:
            calls.append("m5 " + " ".join(a[2:5]))
        elif a[2:4] == ["get", "job"]:
            out = m5.get("jobState", "Complete")
        elif a[2] == "logs":
            out = m5.get("log", "")
        return subprocess.CompletedProcess(cmd, 0, out.encode(), b"")
    if "exec" in cmd:
        blob = {e["name"]: e["value"] for e in pod["spec"]["containers"][0]["env"]}["BLOB"]
        calls.append(f"fetch {blob or 'the newest'}")
        return subprocess.CompletedProcess(cmd, 0, b"SNAP", (blob or "openbao/20261028T033000Z.snap").encode() + b"\n")
    return subprocess.CompletedProcess(cmd, 0, b"", b"")
def kubectl(*args, input=None):
    if args[:2] == ("apply", "-f"): pod.update(json.loads(input))
    return json.dumps(cron).encode() if "cronjob" in args else b""
class Forward:
    addr = "http://bao"
    def open(self): return {"recovery_seal": True, "initialized": True, "sealed": False, "type": "azurekeyvault", "n": 3, "t": 2}
    def close(self): pass
class Stop(BaseException): pass
def force_restore(addr, root, data):
    calls.append(f"force_restore {data.decode()}")
    raise Stop()
def call(addr, method, p, token=None, body=None, ok404=False):
    calls.append(f"bao {method} {p}")
    return {"data": {}}
m.subprocess.run, m.kubectl, m.Forward, m.force_restore = run, kubectl, Forward, force_restore
m.time.sleep = lambda s: None
m.refuse_the_m5 = lambda: None
m.save_before = lambda addr, root, state: calls.append(f"save_before {state}") or "before.snap"
m.cells.tls_context = lambda ns="openbao": None
m.cells.generate_root = lambda addr, keys=None: calls.append("generate_root") or "root"
m.cells.call = call
exit = None
try:
    m.main()
except SystemExit as e:
    exit = str(e)
except Stop:
    pass
print(json.dumps({"calls": calls, "exit": exit}))`;

function restore(m5: M5, extra: string[] = []) {
  const r = spawnSync("python3", ["-I", "-c", HARNESS, RESTORE, JSON.stringify(extra), JSON.stringify(m5)], { encoding: "utf8", cwd: tmpdir() });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout.trim().split("\n").at(-1)!) as { calls: string[]; exit: string | null };
}

const MARK = "https://hub.example.com 20261028T180000Z";

describe("OpenBao's restore waits for the M5's moved mark (AFK-3356)", () => {
  it("refuses on an unmarked store before any root is generated, naming the stop and --blob", () => {
    for (const m5 of [{ table: false }, { mark: null }]) {
      const out = restore(m5);
      expect(out.exit).toMatch(/^✗ the M5's store holds no moved mark, .*nothing done\. Run the switch's stop \(scripts\/switch-off-m5\.mts\) first/);
      expect(out.exit).toContain("names its snapshot with --blob");
      expect(out.calls).not.toContain("generate_root");
      expect(out.calls.some((c) => c.startsWith("fetch") || c.startsWith("m5 create"))).toBe(false);
    }
  });

  it("snapshots the M5 after the mark and restores exactly that blob, never the nightly", () => {
    const out = restore({ mark: MARK, log: "✓ uploaded openbao/20261028T181502Z.snap (123 bytes) to acct/pgbackups\n" });
    expect(out.exit).toBeNull();
    expect(out.calls).toEqual([
      "m5 psql to_regclass",
      "m5 psql board_moved",
      "generate_root",
      "bao GET sys/auth",
      expect.stringMatching(/^m5 create job --from=cronjob\/openbao-snapshot$/),
      "fetch openbao/20261028T181502Z.snap",
      "save_before hub",
      "force_restore SNAP",
      "bao POST auth/token/revoke-self",
    ]);
  });

  it("refuses a snapshot whose stamp isn't after the mark, and revokes its root", () => {
    const out = restore({ mark: MARK, log: "✓ uploaded openbao/20261028T175959Z.snap (123 bytes) to acct/pgbackups\n" });
    expect(out.exit).toBe("✗ the M5's snapshot openbao/20261028T175959Z.snap is no later than the moved mark at 20261028T180000Z: nothing restored");
    expect(out.calls.some((c) => c.startsWith("fetch"))).toBe(false);
    expect(out.calls.at(-1)).toBe("bao POST auth/token/revoke-self");
  });

  it("refuses a snapshot Job that failed or uploaded nothing", () => {
    const out = restore({ mark: MARK, jobState: "Failed", log: "RuntimeError: GET sys/storage/raft/snapshot: HTTP 403\n" });
    expect(out.exit).toMatch(/^✗ the M5's snapshot Job openbao-snapshot-switch-\d{14} uploaded nothing: RuntimeError/);
    expect(out.calls.some((c) => c.startsWith("fetch"))).toBe(false);
  });

  it("leaves --blob and --file as they were: no mark read, no M5 snapshot taken", () => {
    const out = restore({ table: false }, ["--blob", "openbao/20261026T033000Z.snap"]);
    expect(out.exit).toBeNull();
    expect(out.calls).toEqual([
      "generate_root",
      "bao GET sys/auth",
      "fetch openbao/20261026T033000Z.snap",
      "save_before hub",
      "force_restore SNAP",
      "bao POST auth/token/revoke-self",
    ]);
  });
});
