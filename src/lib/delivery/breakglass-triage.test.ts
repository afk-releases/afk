import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

// The laptop kit's triage (AFK-4412), against an installation of its own and
// stand-ins for kubectl and psql on PATH. What it proves: the map is read from
// the installation's files; a cell of another client is read only by its
// agreement, and otherwise nothing reaches it; the store is read by the fixed
// queries alone, of ids, states, counts and times; and the history role's
// password reaches psql only through a mode-600 passfile, removed at exit, at
// Ctrl-C and at SIGTERM, and never on argv, in an environment variable or in
// the output.
const TRIAGE = path.join(__dirname, "../../../deploy/breakglass/triage.py");
const PASSWORD = "not-a-real-history-password-Zq81";

// Each call logged as JSON: argv. Answers by what is asked.
const KUBECTL = String.raw`#!/usr/bin/env python3
import base64, json, os, sys, time
d = os.environ["STAND_IN"]
a = sys.argv[1:]
open(os.path.join(d, "kubectl.log"), "a").write(json.dumps(a) + "\n")
a = [x for x in a if not x.startswith("--request-timeout")]
ctx = a[a.index("--context") + 1] if "--context" in a else None
ns = a[a.index("-n") + 1] if "-n" in a else None
words = [x for i, x in enumerate(a) if not x.startswith("-") and (i == 0 or a[i - 1] not in ("--context", "-n", "-o", "-l", "--field-selector"))]
def out(items): print(json.dumps({"items": items}))
if words[0] == "port-forward":
    port = 15432 if "afk-pg-ro" in words[1] else 1
    open(os.path.join(d, "forward-%d" % port), "w").write(str(os.getpid()))
    print("Forwarding from 127.0.0.1:%d -> 5432" % port, flush=True)
    time.sleep(60)
elif words[:2] == ["get", "secret"]:
    sys.stdout.write(base64.b64encode(os.environ["HISTORY_PASSWORD"].encode()).decode())
elif words[:2] == ["get", "nodes"]:
    out([{"metadata": {"name": "n1", "labels": {"kubernetes.azure.com/agentpool": "system"}}, "status": {"conditions": [{"type": "Ready", "status": "True"}]}},
         {"metadata": {"name": "n2", "labels": {"kubernetes.azure.com/agentpool": "cell"}}, "status": {"conditions": [{"type": "Ready", "status": "False"}]}}])
elif words[:2] == ["get", "namespaces"] and "-l" in a:
    cell = a[a.index("-l") + 1].split("=")[1]
    out([{"metadata": {"name": cell + "-acme-sessions"}}])
elif words[:2] == ["get", "namespaces"] and os.environ.get("NAMESPACES_FAIL"):
    print("error: the server doesn't answer", file=sys.stderr); sys.exit(1)
elif words[:2] == ["get", "namespaces"]:
    def ns(name, **labels): return {"metadata": {"name": name, "labels": {("afk.dev-squad.com/" + k): v for k, v in labels.items()}}}
    out([ns("default"), ns("kube-system"), ns("afk-cell-shared", cell="shared"), ns("shared-acme-sessions", cell="shared", client="acme-id"),
         ns("shared-globex", cell="shared", client="globex-id"), ns("shared-globex-sessions", cell="shared", client="globex-id"),
         ns("shared-initech", cell="shared", client="initech-id"), ns("shared-ops", cell="shared"), ns("other-umbrella", cell="other", client="umbrella-id")])
elif words[:2] == ["get", "pods"] and ns == "afk-cell-shared" and os.environ.get("CELL_PODS_FAIL"):
    print("error: the server doesn't answer", file=sys.stderr); sys.exit(1)
elif words[:2] == ["get", "pods"] and ns == "afk-cell-shared":
    def pod(name, client=None): return {"metadata": {"name": name, "labels": {"afk.dev-squad.com/client": client} if client else {}, "creationTimestamp": "2026-11-27T10:00:00Z"},
                                        "status": {"phase": "Pending", "containerStatuses": [{"ready": False, "state": {"waiting": {"reason": "ImagePullBackOff"}}}]}}
    out([pod("afk-cell-agent-6d9f-abc12"), pod("buildkit-acme-5b8c-q1", "acme-id"), pod("buildkit-globex-7c9d-x2", "globex-id"), pod("buildkit-initech-1a2b-zz", "initech-id")])
elif words[:2] == ["get", "events"] and ns == "afk-cell-shared":
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    out([{"metadata": {"creationTimestamp": now}, "reason": "Failed", "message": "pulling image for globex", "involvedObject": {"kind": "Pod", "name": "buildkit-globex-7c9d-x2"}, "count": 3},
         {"metadata": {"creationTimestamp": now}, "reason": "BackOff", "message": "agent backing off", "involvedObject": {"kind": "Pod", "name": "afk-cell-agent-6d9f-abc12"}, "count": 1}])
elif words[:2] == ["get", "pods"]:
    out([{"metadata": {"name": "s-1", "creationTimestamp": "2026-11-04T10:00:00Z"}, "status": {"phase": "Pending", "conditions": [{"type": "PodScheduled", "status": "False", "reason": "Unschedulable", "message": "0/2 nodes are available"}]}}] if ns and ns.endswith("-sessions") else [])
elif words[:2] == ["get", "resourcequotas"]:
    out([{"metadata": {"name": "afk-cell"}, "status": {"hard": {"limits.memory": "60Gi"}, "used": {"limits.memory": "60Gi"}}}] if ns and ns.endswith("-sessions") else [])
elif words[:2] == ["get", "events"]:
    out([])
elif words[:2] == ["get", "sandboxes.agents.x-k8s.io"]:
    out([{"metadata": {"name": "s-ended", "labels": {"afk.dev-squad.com/session": "11111111-1111-4111-8111-111111111111"}}, "spec": {"operatingMode": "Running"}},
         {"metadata": {"name": "s-live", "labels": {"afk.dev-squad.com/session": "22222222-2222-4222-8222-222222222222"}}, "spec": {"operatingMode": "Running"}},
         {"metadata": {"name": "s-old", "labels": {"afk.dev-squad.com/session": "33333333-3333-4333-8333-333333333333"}}, "spec": {"operatingMode": "Suspended"}}])
elif words[:2] == ["get", "clusters.postgresql.cnpg.io"]:
    print(json.dumps({"spec": {"instances": 2}, "status": {"phase": "Cluster in healthy state", "readyInstances": 2, "currentPrimary": "afk-pg-1"}}))
else:
    print("unexpected: %r" % a, file=sys.stderr); sys.exit(1)
`;

// Logs its argv, its whole environment and its passfile as it found it, then
// answers each fixed query. STALL makes it wait, for a signal to land. Like
// kubectl's forward to a Service (AFK-6014), the forward it reads through
// serves one connection: refused where that forward has gone, and ended once
// the query is answered.
const PSQL = String.raw`#!/usr/bin/env python3
import json, os, signal, stat, sys, time
d = os.environ["STAND_IN"]
query = sys.stdin.read()
fwd = os.path.join(d, "forward-%s" % sys.argv[sys.argv.index("-p") + 1])
try:
    pid = int(open(fwd).read())
    os.kill(pid, 0)
except (OSError, ValueError):
    print('psql: error: connection to server at "127.0.0.1", port %s failed: Connection refused' % sys.argv[sys.argv.index("-p") + 1], file=sys.stderr)
    sys.exit(2)
os.remove(fwd)
pf = os.environ.get("PGPASSFILE")
seen = {"argv": sys.argv, "env": dict(os.environ), "query": query, "passfile": pf,
        "mode": oct(stat.S_IMODE(os.stat(pf).st_mode)) if pf and os.path.exists(pf) else None,
        "dirmode": oct(stat.S_IMODE(os.stat(os.path.dirname(pf)).st_mode)) if pf else None,
        "holds": bool(pf) and os.environ["HISTORY_PASSWORD"] in open(pf).read()}
open(os.path.join(d, "psql.log"), "a").write(json.dumps(seen) + "\n")
if os.environ.get("STALL"):
    open(os.path.join(d, "stalled"), "w").write("")
    time.sleep(60)
if "FROM cells" in query:
    print("name,last_seen_at,paused_at,forgotten_at,store_now")
    print("own,2026-11-04 12:00:00.000+00,,,2026-11-04 12:00:40.512+00")
elif "session_events" in query:
    print("cell,hour,starts,errors,do_start_failures")
    print("own,2026-11-04 11:00,12,9,3")
elif "FROM sessions" in query:
    print("id,status")
    print("11111111-1111-4111-8111-111111111111,ended")
    print("22222222-2222-4222-8222-222222222222,running")
os.kill(pid, signal.SIGTERM)
`;

function installation(): { root: string; standIn: string; env: NodeJS.ProcessEnv } {
  const root = mkdtempSync(path.join(tmpdir(), "breakglass-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const put = (p: string, s: string) => {
    mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    writeFileSync(path.join(root, p), s);
  };
  put("afk.commit", "0000000000000000000000000000000000000000\n");
  put("hub/hub.env", "AFK_KUBE_CONTEXT=ctx-hub\nAFK_HUB_VALUES=values.yaml\n");
  put("hub/values.yaml", "name: example\nhostnames:\n  board: door.invalid\n  machines: machines.door.invalid\npostgres:\n  database: afk\n");
  const cell = (name: string, ctx: string) => {
    put(`cells/${name}/cell.env`, `CELL_NAME=${name}\nCELL_VALUES=values.yaml\nCELL_KUBE_CONTEXT=${ctx}\nHUB=../../hub\n`);
    put(`cells/${name}/values.yaml`, `name: ${name}\ndisplayName: "${name}'s cell"\nclientQuota:\n  pods: "30"\n  requests.memory: 26Gi\npool:\n  node: { memory: 10Gi, most: 6 }\n`);
  };
  cell("own", "ctx-hub");
  cell("agreed", "ctx-agreed");
  cell("other", "ctx-other");
  put("cells/elsewhere/cell.env", "CELL_NAME=elsewhere\nCELL_KUBE_CONTEXT=ctx-elsewhere\nHUB=../../another-hub\n");
  put("breakglass/map.env", '# what no values file holds\nOWN_CELLS="own"\nAGREEMENT_agreed="db20a02b-1e36-4a1e-bba4-22cef0735b0f 2026-11-04 Agreed Client Ltd"\n');
  const standIn = path.join(root, ".stand-in");
  mkdirSync(path.join(standIn, "bin"), { recursive: true });
  for (const [name, body] of [["kubectl", KUBECTL], ["psql", PSQL]]) {
    writeFileSync(path.join(standIn, "bin", name), body);
    chmodSync(path.join(standIn, "bin", name), 0o755);
  }
  const tmp = path.join(standIn, "tmp");
  mkdirSync(tmp);
  return {
    root,
    standIn,
    env: { ...process.env, PATH: `${path.join(standIn, "bin")}:${process.env.PATH}`, STAND_IN: standIn, HISTORY_PASSWORD: PASSWORD, TMPDIR: tmp },
  };
}

const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

describe("the laptop kit's triage", () => {
  it("reads the map from the installation's files, and map.env only for what they don't hold", () => {
    const { root, env } = installation();
    const r = spawnSync("python3", [TRIAGE, "map", "--root", root], { cwd: root, env, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const m = JSON.parse(r.stdout);
    expect(m.hub).toMatchObject({ context: "ctx-hub", door: "door.invalid", database: "afk", namespaces: ["afk", "openbao"] });
    expect(m.cells.map((c: { name: string }) => c.name)).toEqual(["agreed", "other", "own"]);
    const own = m.cells.find((c: { name: string }) => c.name === "own");
    expect(own).toMatchObject({ context: "ctx-hub", namespace: "afk-cell-own", quota: { pods: "30", "requests.memory": "26Gi" }, own: true, read: true });
    expect(m.cells.find((c: { name: string }) => c.name === "agreed")).toMatchObject({
      agreement: { document: "db20a02b-1e36-4a1e-bba4-22cef0735b0f", date: "2026-11-04", client: "Agreed Client Ltd" },
      read: true,
    });
    expect(m.cells.find((c: { name: string }) => c.name === "other")).toMatchObject({ own: false, agreement: null, read: false });
    // A test copy's hub lives in one namespace of its own.
    const copy = spawnSync("python3", [TRIAGE, "map", "--root", root, "--hub-namespaces", "do-copy-1"], { cwd: root, env, encoding: "utf8" });
    expect(JSON.parse(copy.stdout).hub.namespaces).toEqual(["do-copy-1"]);
  });

  it("sweeps the hub, its own cells and an agreed one, skips another client's, and reads the store by its fixed queries", () => {
    const { root, standIn, env } = installation();
    const r = spawnSync("python3", [TRIAGE, "--root", root], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
    expect(r.status, r.stderr).toBe(0);
    const out = r.stdout;
    expect(out).toContain("== hub example (context ctx-hub)");
    expect(out).toContain("nodes: cell 0/1 Ready; system 1/1 Ready");
    expect(out).toContain("afk-pg: Cluster in healthy state, 2 of 2 instances ready, primary afk-pg-1");
    expect(out).toContain("== cell own (context ctx-hub, own)");
    expect(out).toContain("== cell agreed (context ctx-agreed, by agreement db20a02b-1e36-4a1e-bba4-22cef0735b0f of 2026-11-04 (Agreed Client Ltd))");
    expect(out).toContain("s-1: Unschedulable: 0/2 nodes are available");
    expect(out).toContain("quota afk-cell: limits.memory 60Gi/60Gi FULL");
    expect(out).toContain("== cell other: skipped, another client's cell with no agreement in breakglass/map.env");
    // Measured against the store's now(), not the sweep's start (AFK-6015).
    expect(out).toContain("cell own: on, its agent polled 40 s ago");
    expect(out).toContain("own 2026-11-04 11:00: 12 / 9 / 3");
    expect(out).toContain("Sandboxes held Running for sessions that have ended: 2 of 4 Running");
    expect(out).toContain("own-acme-sessions/s-ended: session 11111111-1111-4111-8111-111111111111 ended");
    expect(out).not.toContain("elsewhere");
    // Nothing reached the cell with no agreement, nor a cell of another hub.
    const calls = lines(path.join(standIn, "kubectl.log")).map((a: string[]) => a.join(" "));
    expect(calls.some((c) => c.includes("ctx-other") || c.includes("ctx-elsewhere"))).toBe(false);
    expect(calls.some((c) => c.includes("ctx-agreed"))).toBe(true);
    // Only the fixed queries ran, and none reads a payload or a body.
    const queries = lines(path.join(standIn, "psql.log")).map((s: { query: string }) => s.query);
    expect(queries).toHaveLength(3);
    // Each through a forward of its own, since one serves a single connection.
    expect(calls.filter((c) => c.includes("port-forward svc/afk-pg-ro"))).toHaveLength(3);
    expect(out).not.toMatch(/couldn't read \(.*Connection refused/);
    for (const q of queries) expect(q).not.toMatch(/payload|body|title|content|token/i);
  });

  it("hands psql the password only in a mode-600 passfile it removes, never argv, environment or output", () => {
    const { root, standIn, env } = installation();
    const r = spawnSync("python3", [TRIAGE, "--root", root], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout + r.stderr).not.toContain(PASSWORD);
    const seen = lines(path.join(standIn, "psql.log"));
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) {
      expect(s.argv.join(" ")).not.toContain(PASSWORD);
      expect(Object.entries(s.env).filter(([k, v]) => k !== "HISTORY_PASSWORD" && String(v).includes(PASSWORD))).toEqual([]);
      expect(s.env.PGPASSWORD).toBeUndefined();
      expect(s.env.PGOPTIONS).toContain("default_transaction_read_only=on");
      expect(s.argv).toEqual(expect.arrayContaining(["-U", "afk_history", "-h", "127.0.0.1", "-p", "15432"]));
      expect(s).toMatchObject({ mode: "0o600", dirmode: "0o700", holds: true });
      expect(existsSync(s.passfile)).toBe(false);
    }
    expect(readdirSync(path.join(standIn, "tmp"))).toEqual([]);
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    it(`removes the passfile when a ${signal} stops it mid-query`, async () => {
      const { root, standIn, env } = installation();
      const child = spawn("python3", [TRIAGE, "--root", root], { cwd: root, env: { ...env, STALL: "1" }, stdio: "pipe" });
      let output = "";
      child.stdout.on("data", (b) => (output += b));
      child.stderr.on("data", (b) => (output += b));
      const stalled = path.join(standIn, "stalled");
      for (let i = 0; i < 300 && !existsSync(stalled); i++) await new Promise((r) => setTimeout(r, 100));
      expect(existsSync(stalled)).toBe(true);
      const [seen] = lines(path.join(standIn, "psql.log"));
      expect(existsSync(seen.passfile)).toBe(true);
      child.kill(signal);
      await new Promise((r) => child.on("exit", r));
      expect(existsSync(seen.passfile)).toBe(false);
      expect(readdirSync(path.join(standIn, "tmp"))).toEqual([]);
      expect(output).not.toContain(PASSWORD);
    }, 60_000);
  }

  it("runs a query of the person's own only where it reads", () => {
    const { root, env } = installation();
    const r = spawnSync("python3", [TRIAGE, "sql", "DELETE FROM todos", "--root", root], { cwd: root, env, encoding: "utf8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("only a query that reads");
  });
});

// A shared cell (AFK-11320): `shared` serves acme-id as the operator's own
// client, initech-id by agreement and globex-id with neither. Read by client
// id, as the cell agent labels each namespace (afk.dev-squad.com/client).
function sharedInstallation() {
  const inst = installation();
  const { root } = inst;
  mkdirSync(path.join(root, "cells/shared"), { recursive: true });
  writeFileSync(path.join(root, "cells/shared/cell.env"), "CELL_NAME=shared\nCELL_VALUES=values.yaml\nCELL_KUBE_CONTEXT=ctx-hub\nHUB=../../hub\n");
  writeFileSync(path.join(root, "cells/shared/values.yaml"), "name: shared\n");
  writeFileSync(
    path.join(root, "breakglass/map.env"),
    'OWN_CELLS="own"\nAGREEMENT_agreed="7e1f0c2a-9b3d-4c5e-8f60-1a2b3c4d5e6f 2026-11-04 Agreed Client Ltd"\n' +
      'CLIENTS_shared="acme-id"\nAGREEMENT_shared__initech_id="0a1b2c3d-0000-4000-8000-000000000001 2026-11-27 Initech"\n',
  );
  return inst;
}

describe("the laptop kit's triage on a shared cell", () => {
  it("reads a shared cell's map by client id, and an unshared cell's as before", () => {
    const { root, env } = sharedInstallation();
    const r = spawnSync("python3", [TRIAGE, "map", "--root", root], { cwd: root, env, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const m = JSON.parse(r.stdout);
    const byName = Object.fromEntries(m.cells.map((c: { name: string }) => [c.name, c]));
    expect(byName).toMatchObject({
      shared: {
        shared: true,
        own: false,
        read: true,
        clients: ["acme-id"],
        agreements: [{ clientId: "initech-id", document: "0a1b2c3d-0000-4000-8000-000000000001", date: "2026-11-27", client: "Initech" }],
        agreementMalformed: false,
      },
      own: { shared: false, own: true, read: true, clients: [], agreements: [] },
      agreed: { shared: false, read: true, agreement: { client: "Agreed Client Ltd" } },
      other: { shared: false, read: false },
    });
    expect(m.mapDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("sweeps only own and agreeing clients' namespaces, leaves other clients' pods out, and writes what the kit may read", () => {
    const { root, standIn, env } = sharedInstallation();
    const r = spawnSync("python3", [TRIAGE, "--root", root], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
    expect(r.status, r.stderr).toBe(0);
    const out = r.stdout;
    const start = out.indexOf("== cell shared");
    const section = out.slice(start, out.indexOf("\n== ", start + 1));
    for (const line of [
      "== cell shared (context ctx-hub, shared: own clients acme-id; initech-id by agreement 0a1b2c3d-0000-4000-8000-000000000001 of 2026-11-27 (Initech))",
      "nodes: ",
      "namespaces of other clients left unread: 2",
      "pods of other clients in afk-cell-shared left out: 1",
      // The cell's own namespace counts and reads only the pods left in, and the events about them.
      "  afk-cell-shared\n    pods: 3, 3 not Ready\n",
      "afk-cell-agent-6d9f-abc12: ImagePullBackOff",
      "BackOff x1 on Pod afk-cell-agent-6d9f-abc12",
      ...["shared-acme-sessions", "shared-initech", "shared-ops"].map((ns) => `  ${ns}\n`),
    ])
      expect(section).toContain(line);
    expect(section).not.toContain("globex");
    // No call names another client's namespace.
    const calls = lines(path.join(standIn, "kubectl.log")).map((a: string[]) => a.join(" "));
    expect(calls.some((c) => c.includes("globex") || c.includes("umbrella"))).toBe(false);
    const reads = JSON.parse(readFileSync(path.join(root, "breakglass/kit-reads.json"), "utf8"));
    const digest = createHash("sha256").update(readFileSync(path.join(root, "breakglass/map.env"))).digest("hex");
    expect(reads.contexts).toEqual([
      expect.objectContaining({
        context: "ctx-hub",
        cell: "shared",
        namespace: "afk-cell-shared",
        namespaces: ["afk-cell-shared", "default", "kube-system", "other-umbrella", "shared-acme-sessions", "shared-initech", "shared-ops"],
        pods: ["buildkit-globex-7c9d-x2"],
        podsRead: ["afk-cell-agent-6d9f-abc12", "buildkit-acme-5b8c-q1", "buildkit-initech-1a2b-zz"],
        map: digest,
      }),
    ]);
  });

  it("leaves the cell's own namespace unread, and writes no entry, where its pods can't be listed", () => {
    const { root, standIn, env } = sharedInstallation();
    const r = spawnSync("python3", [TRIAGE, "--root", root], { cwd: root, env: { ...env, CELL_PODS_FAIL: "1" }, encoding: "utf8", timeout: 60_000 });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("afk-cell-shared: pods couldn't read");
    expect(r.stdout).not.toMatch(/globex|  afk-cell-shared\n/);
    const calls = lines(path.join(standIn, "kubectl.log")).map((a: string[]) => a.join(" "));
    expect(calls.filter((c) => c.includes("-n afk-cell-shared") && !c.includes("get pods"))).toEqual([]);
    expect(JSON.parse(readFileSync(path.join(root, "breakglass/kit-reads.json"), "utf8")).contexts).toEqual([]);
  });

  it("drops a shared cell's entry when its namespaces can't be listed, and keeps other contexts' entries", () => {
    const { root, env } = sharedInstallation();
    writeFileSync(
      path.join(root, "breakglass/kit-reads.json"),
      JSON.stringify({ contexts: [{ context: "ctx-hub", cell: "shared", namespaces: ["shared-globex"] }, { context: "ctx-elsewhere", cell: "far" }] }),
    );
    const r = spawnSync("python3", [TRIAGE, "--root", root], { cwd: root, env: { ...env, NAMESPACES_FAIL: "1" }, encoding: "utf8", timeout: 60_000 });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("namespaces: couldn't list");
    expect(JSON.parse(readFileSync(path.join(root, "breakglass/kit-reads.json"), "utf8")).contexts).toEqual([{ context: "ctx-elsewhere", cell: "far" }]);
  });
});
