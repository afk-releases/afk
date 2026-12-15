import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Agent as HttpsAgent, createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CopyArgs } from "../src/lib/cells/types.ts";
import { DOOR_CN, DOOR_REQUEST_INFO, doorKey, RENEW_ANSWERS, renewAnswers, requestInfo } from "../src/lib/cells/door.fixture.ts";
import {
  FROM_CNPG_OPERATOR,
  SERVED_SINCE,
  Agent,
  claimReason,
  podRefusals,
  diskRefusals,
  DISK_REFUSED_FOR_MS,
  certificateRequest,
  holdsOff,
  REPLACED_WAIT_MS,
  renewDue,
  bytesOf,
  checkPod,
  CHECK_CPU_MILLIS,
  clientManifests,
  environmentManifests,
  environmentName,
  forwardable,
  runnerUpgradable,
  mirrorImage,
  namespacesOf,
  newKey,
  productSlug,
  readConfig,
  runningImages,
  sandboxMode,
  oomKillsOf,
  parseDf,
  registryDiskLine,
  podPlaces,
  probeOnce,
  poolNodesOf,
  POOL_LABEL,
  sessionClaim,
  sessionSandbox,
  stepOf,
  TICKET_ANNOTATION,
  warmPool,
  stuck,
  vclusterBinding,
  vclusterValues,
  tokensHeld,
  tokenSweepAction,
  failedPodLines,
  failedPodsSaid,
  podsByController,
  ownPoliciesOf,
  type CheckArgs,
  type Kube,
  type SessionArgs,
  type WarmOrder,
} from "./agent.mts";
import { mergePatch, sandboxStore } from "./sandbox-kube.fixture.ts";
import { NODE_PODS, replacingPatch } from "./templates.mts";

/**
 * The cell agent (AFK-811), off-cluster: the certificate request it writes
 * by hand, what its forwarders pass, and what it makes for each client.
 */

const cfg = readConfig({
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_DENY_CIDRS: JSON.stringify(["10.244.0.0/16", "10.0.0.0/16"]),
  CELL_DOOR_PODS: JSON.stringify({ namespace: "envoy-gateway-system", labels: { "gateway.envoyproxy.io/owning-gateway-name": "afk-hub" } }),
  CELL_CLIENT_QUOTA: JSON.stringify({ pods: "20" }),
});

describe("the certificate request", () => {
  it("is a PKCS#10 request openssl verifies, for the cell's common name", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-cell-csr-"));
    try {
      writeFileSync(path.join(dir, "r.csr"), certificateRequest(newKey(), "afk-cell:1234"));
      const out = execFileSync("openssl", ["req", "-in", path.join(dir, "r.csr"), "-noout", "-verify", "-subject"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(out).toMatch(/CN\s*=\s*afk-cell:1234/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The Mac agent keeps a copy of this door code (AFK-1931). Each agent's
  // test holds its copy to the answers in door.fixture.ts (AFK-2549), as
  // mac-agent/agent.test.ts does.
  it("is the door's request the Mac agent writes too, for one key and name", () => {
    expect(requestInfo(certificateRequest(doorKey(), DOOR_CN))).toBe(DOOR_REQUEST_INFO);
  });

  it("is renewed when a Mac's is: once a third of its life is left", () => {
    expect(renewAnswers(renewDue)).toEqual(RENEW_ANSWERS);
  });
});

describe("the forwarders", () => {
  it("pass Zot's pull side and nothing else", () => {
    expect(forwardable("zot", "GET", "/v2/")).toBe(true);
    expect(forwardable("zot", "GET", "/v2/afk/runner/manifests/sha256:abc")).toBe(true);
    expect(forwardable("zot", "HEAD", "/v2/afk/runner/blobs/sha256:abc")).toBe(true);
    expect(forwardable("zot", "PUT", "/v2/afk/runner/manifests/x")).toBe(false);
    expect(forwardable("zot", "POST", "/v2/afk/runner/blobs/uploads/")).toBe(false);
    expect(forwardable("zot", "GET", "/api/cells/agent/poll")).toBe(false);
    expect(forwardable("zot", "GET", "/v2/../api/x")).toBe(false);
  });

  it("pass OpenBao's login and reads of the two mounts, never its admin", () => {
    expect(forwardable("openbao", "POST", "/v1/auth/jwt-cells/login")).toBe(true);
    expect(forwardable("openbao", "PUT", "/v1/auth/jwt-cells/login")).toBe(true);
    expect(forwardable("openbao", "GET", "/v1/environment/data/board/clients/c1/proof")).toBe(true);
    expect(forwardable("openbao", "GET", "/v1/delivery/data/board/clients/c1/target")).toBe(true);
    expect(forwardable("openbao", "GET", "/v1/auth/token/lookup-self")).toBe(true);
    expect(forwardable("openbao", "PUT", "/v1/environment/data/board/clients/c1/proof")).toBe(false);
    expect(forwardable("openbao", "GET", "/v1/sys/mounts")).toBe(false);
    expect(forwardable("openbao", "GET", "/v1/afk/data/accounts/x")).toBe(false);
    expect(forwardable("openbao", "GET", "/v1/working/data/board/x")).toBe(false);
    expect(forwardable("openbao", "POST", "/v1/auth/jwt-board/login")).toBe(false);
  });

  it("pass a session's runner its own routes, its boot and its git, and nothing else (AFK-639)", () => {
    const id = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
    for (const route of ["hello", "events", "call", "memory", "usage", "inbox", "account-token", "mcp/harness"]) {
      expect(forwardable("runner", "POST", `/api/runner/${id}/${route}`)).toBe(true);
    }
    expect(forwardable("runner", "POST", "/api/runner/boot")).toBe(true);
    expect(forwardable("runner", "PUT", `/api/runner/${id}/transcript?cli=${id}`)).toBe(true);
    expect(forwardable("runner", "GET", `/api/runner/${id}/transcript?cli=${id}`)).toBe(true);
    expect(forwardable("runner", "GET", "/git/afk/afk.git/info/refs?service=git-upload-pack")).toBe(true);
    expect(forwardable("runner", "POST", "/git/afk/afk.git/git-receive-pack")).toBe(true);
    expect(forwardable("runner", "GET", "/git/afk/afk.git/info/refs?service=other")).toBe(false);
    expect(forwardable("runner", "GET", `/api/runner/${id}/hello`)).toBe(false);
    expect(forwardable("runner", "POST", `/api/runner/${id}/grant`)).toBe(false);
    expect(forwardable("runner", "GET", `/api/runner/${id}/account-token`)).toBe(false);
    expect(forwardable("runner", "POST", `/api/sessions/${id}/answer`)).toBe(false);
    expect(forwardable("runner", "POST", "/api/mcp")).toBe(false);
    expect(forwardable("runner", "POST", "/api/cells/agent/poll")).toBe(false);
    expect(forwardable("runner", "POST", `/api/runner/${id}/../../cells/agent/poll`)).toBe(false);
    expect(forwardable("runner", "GET", "/v2/afk/runner/manifests/x")).toBe(false);
  });

  it("pass a session's scripts the Mac service's jobs and mac.mjs, and nothing else of /api/macs (AFK-965)", () => {
    for (const [m, p] of [["POST", "/api/macs/jobs"], ["GET", "/api/macs/jobs"], ["GET", "/api/macs/jobs/j1?wait=1"], ["POST", "/api/macs/jobs/j1/sim"], ["DELETE", "/api/macs/jobs/j1?discard=1"], ["GET", "/api/macs/jobs/j1/files/app"], ["POST", "/api/macs/jobs/j1/recordings/r1/stop"], ["DELETE", "/api/macs/jobs/j1/appium/session/abc"], ["GET", "/api/macs/mac.mjs"]]) {
      expect(forwardable("runner", m, p), `${m} ${p}`).toBe(true);
    }
    for (const [m, p] of [["POST", "/api/macs/mac.mjs"], ["GET", "/api/macs"], ["POST", "/api/macs/agent/poll"], ["POST", "/api/macs/join-codes"], ["GET", "/api/macs/setup.sh"], ["GET", "/api/macs/jobs/../agent/poll"], ["PATCH", "/api/macs/jobs/j1"], ["GET", "/api/macs/jobsx"]]) {
      expect(forwardable("runner", m, p), `${m} ${p}`).toBe(false);
    }
  });

  it("carry one upgrade, a pod's simulator pipe, and nothing else (AFK-965)", () => {
    const id = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
    expect(runnerUpgradable("GET", `/ws/runner/${id}/sim/afkl-0b9183c8a8e0.sock`)).toBe(true);
    expect(runnerUpgradable("GET", `/ws/runner/${id}/sim/afkd-6C1B2C83-6F0E-4C55-9B7A-6A1D2B3C4D5E.sock`)).toBe(true);
    expect(runnerUpgradable("POST", `/ws/runner/${id}/sim/afkl-0b9183c8a8e0.sock`)).toBe(false);
    for (const p of [`/ws/pty/x`, `/ws/mac-stream/v1`, `/ws/live`, `/ws/runner/${id}/sim/../../pty/x`, `/ws/runner/${id}/sim/afkl-x`, `/runner/${id}/sim/afkl-x.sock`, `/ws/runner/s1/sim/afkl-x.sock`]) {
      expect(runnerUpgradable("GET", p), p).toBe(false);
    }
  });

  it("carry a pod's screen pipe too, by its stream's name alone (AFK-963)", () => {
    const id = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
    expect(runnerUpgradable("GET", `/ws/runner/${id}/cdp/AbCd_-0123456789xyzQWE`)).toBe(true);
    expect(runnerUpgradable("POST", `/ws/runner/${id}/cdp/AbCd_-0123456789xyzQWE`)).toBe(false);
    for (const p of [`/ws/runner/${id}/cdp/short`, `/ws/runner/${id}/cdp/a.b.c.d.e.f.g`, `/ws/runner/${id}/cdp/../../pty/xxxxxxxx`, `/ws/runner/s1/cdp/AbCd_-0123456789`, `/ws/runner/${id}/cdp/AbCd_-0123456789/x`]) {
      expect(runnerUpgradable("GET", p), p).toBe(false);
    }
  });

  it("carry a pod's port pipe too, by its stream's name alone (AFK-1157)", () => {
    const id = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
    expect(runnerUpgradable("GET", `/ws/runner/${id}/fwd/AbCd_-0123456789xyzQWE`)).toBe(true);
    expect(runnerUpgradable("POST", `/ws/runner/${id}/fwd/AbCd_-0123456789xyzQWE`)).toBe(false);
    for (const p of [`/ws/runner/${id}/fwd/short`, `/ws/runner/${id}/fwd/127.0.0.1:5432`, `/ws/runner/${id}/fwd/../../pty/xxxxxxxx`, `/ws/runner/s1/fwd/AbCd_-0123456789`, `/ws/runner/${id}/fwd/AbCd_-0123456789/x`]) {
      expect(runnerUpgradable("GET", p), p).toBe(false);
    }
  });

  it("carry a pod's shell pipe too, by its stream's name alone (AFK-964)", () => {
    const id = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
    expect(runnerUpgradable("GET", `/ws/runner/${id}/pty/AbCd_-0123456789xyzQWE`)).toBe(true);
    expect(runnerUpgradable("POST", `/ws/runner/${id}/pty/AbCd_-0123456789xyzQWE`)).toBe(false);
    for (const p of [`/ws/runner/${id}/pty/short`, `/ws/runner/${id}/pty/../../cdp/xxxxxxxx`, `/ws/runner/s1/pty/AbCd_-0123456789`, `/ws/runner/${id}/pty/AbCd_-0123456789/x`, `/ws/pty/AbCd_-0123456789xyzQWE`]) {
      expect(runnerUpgradable("GET", p), p).toBe(false);
    }
  });

  it("joins a pod's simulator pipe to the hub, with the cell's token added, both ways (AFK-965)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-pipe-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", path.join(dir, "k"), "-out", path.join(dir, "c")], { cwd: dir, stdio: "ignore" });
    const seen: Record<string, string | undefined>[] = [];
    const hub = createHttpsServer({ key: readFileSync(path.join(dir, "k")), cert: readFileSync(path.join(dir, "c")) });
    const wss = new WebSocketServer({ noServer: true });
    hub.on("upgrade", (req, socket, head) => {
      seen.push({ url: req.url, cell: req.headers["x-afk-cell"] as string, auth: req.headers.authorization });
      wss.handleUpgrade(req, socket, head, (ws) => ws.on("message", (d) => ws.send(Buffer.concat([Buffer.from("hub:"), d as Buffer]))));
    });
    await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
    const agent = new Agent(readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: `https://127.0.0.1:${(hub.address() as AddressInfo).port}`, HUB_JOIN: "https://join.example.test", CELL_ZOT_HOST: "zot.fixture.example.test", CELL_CLIENT_ROLE: "r" }), {} as Kube);
    agent.forwards = new HttpsAgent({ rejectUnauthorized: false });
    agent.identity = { cellId: "c1", token: "afkcell.c1.sig" } as unknown as typeof agent.identity;
    const forwarder = agent.forwarder("runner", 0);
    await new Promise<void>((r) => (forwarder.listening ? r() : forwarder.once("listening", () => r())));
    const at = `ws://127.0.0.1:${(forwarder.address() as AddressInfo).port}`;
    const id = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
    try {
      const ws = new WebSocket(`${at}/ws/runner/${id}/sim/afkl-0b9183c8a8e0.sock`, { headers: { authorization: "Bearer session-token", "x-afk-cell": "forged" } });
      const echoed = await new Promise<string>((resolve, reject) => {
        ws.on("open", () => ws.send(Buffer.from("SETTINGS")));
        ws.on("message", (d) => resolve(String(d)));
        ws.on("error", reject);
      });
      ws.close();
      expect(echoed).toBe("hub:SETTINGS");
      expect(seen).toEqual([{ url: `/ws/runner/${id}/sim/afkl-0b9183c8a8e0.sock`, cell: "afkcell.c1.sig", auth: "Bearer session-token" }]);
      const refused = new WebSocket(`${at}/ws/pty/x`);
      const status = await new Promise<number>((resolve) => refused.on("unexpected-response", (_q, res) => resolve(res.statusCode ?? 0)).on("error", () => resolve(-1)));
      expect(status).toBe(403);
      expect(seen).toHaveLength(1);
    } finally {
      forwarder.close();
      hub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a client's place in the cell", () => {
  const client = { id: "c1", slug: "Globex", name: "Globex" };

  it("is a namespace per purpose, named for the cell, labelled with it, bound only to the cell's client role", () => {
    expect(namespacesOf(cfg, client)).toEqual({
      workloads: "fixture-globex",
      delivery: "fixture-globex-delivery",
      checks: "fixture-globex-checks",
      sessions: "fixture-globex-sessions",
      builds: "fixture-globex-builds",
    });
    const m = clientManifests(cfg, client, "workloads");
    const ns = m.find((x) => x.body.kind === "Namespace")!;
    expect(ns.body.metadata.labels).toMatchObject({ "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/client": "c1" });
    const rb = m.find((x) => x.body.kind === "RoleBinding")!;
    expect(rb.body.roleRef).toEqual({ apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "afk-cell-fixture-client" });
    // Only an environment's namespace holds a store, reading that environment alone (AFK-2529).
    expect(m.some((x) => x.body.kind === "SecretStore")).toBe(false);
    expect(clientManifests(cfg, client, "delivery").some((x) => x.body.kind === "SecretStore")).toBe(false);
    // A slim cell (AFK-1210) has no External Secrets at all.
    const slim = { ...cfg, openbao: false };
    expect(clientManifests(slim, client, "workloads").some((x) => x.body.kind === "SecretStore")).toBe(false);
    expect(cfg.openbao).toBe(true);
    expect(readConfig({ CELL_NAME: "i", CELL_NAMESPACE: "n", HUB_MACHINES: "https://m", HUB_JOIN: "https://j", CELL_ZOT_HOST: "z", CELL_CLIENT_ROLE: "r", CELL_OPENBAO: "0" }).openbao).toBe(false);
    // Checks run a branch's code unattended: their namespace has no way to a secret.
    expect(clientManifests(cfg, client, "checks").some((x) => x.body.kind === "SecretStore" || x.body.kind === "Secret")).toBe(false);
    // A quota on requests needs defaults, or a pod that names none is refused.
    expect(m.find((x) => x.body.kind === "LimitRange")!.body.spec.limits[0].defaultRequest).toEqual({ cpu: "100m", memory: "128Mi" });
  });

  it("reaches the hub only through its door: everything but the hub's ranges, DNS, its own cell and the door's pods", () => {
    const np = clientManifests(cfg, client, "workloads").find((x) => x.body.kind === "NetworkPolicy")!.body.spec;
    expect(np.egress[0]).toEqual({ to: [{ ipBlock: { cidr: "0.0.0.0/0", except: ["10.244.0.0/16", "10.0.0.0/16"] } }] });
    expect(np.egress.at(-1).to[0].namespaceSelector.matchLabels).toEqual({ "kubernetes.io/metadata.name": "envoy-gateway-system" });
    expect(np.ingress).toEqual([{ from: [{ namespaceSelector: { matchLabels: { "afk.dev-squad.com/cell": "fixture" } } }] }, FROM_CNPG_OPERATOR]);
  });

  it("lets the CNPG operator poll Postgres on 8000 in workloads namespaces alone (AFK-1735)", () => {
    expect(FROM_CNPG_OPERATOR).toEqual({
      from: [
        {
          namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "cnpg-system" } },
          podSelector: { matchLabels: { "app.kubernetes.io/name": "cloudnative-pg" } },
        },
      ],
      ports: [{ port: 8000, protocol: "TCP" }],
    });
    const ingressOf = (purpose: "workloads" | "checks" | "builds" | "sessions") =>
      clientManifests(cfg, client, purpose).find((x) => x.body.kind === "NetworkPolicy")!.body.spec.ingress;
    expect(ingressOf("workloads")).toContainEqual(FROM_CNPG_OPERATOR);
    for (const purpose of ["checks", "builds", "sessions"] as const) expect(ingressOf(purpose)).not.toContainEqual(FROM_CNPG_OPERATOR);
  });
});

describe("reconciling", () => {
  function fake() {
    const applied = new Map<string, Record<string, any>>();
    const removed: string[] = [];
    const kube: Kube = {
      async get() {
        return null;
      },
      async apply(p, body) {
        applied.set(p, body);
        return body;
      },
      async create(_p, body) {
        return body;
      },
      async patch(_p, body) {
        return body;
      },
      async remove(p) {
        removed.push(p);
      },
      async text() {
        return "";
      },
      async list(p) {
        if (!p.startsWith("/api/v1/namespaces?")) return [];
        return [...applied.values()]
          .filter((b) => b.kind === "Namespace" && !removed.includes(`/api/v1/namespaces/${b.metadata.name}`))
          .map((b) => ({ metadata: b.metadata, status: { phase: "Active" } }));
      },
    };
    return { kube, applied, removed };
  }

  it("makes a served client's namespaces with its JWTs, and removes them once its hub releases the client", async () => {
    const { kube, applied, removed } = fake();
    const agent = new Agent(cfg, kube);
    const asked: unknown[] = [];
    agent.call = async (_o: string, route: string, body: any) => {
      asked.push([route, body]);
      return { jwt: `jwt-for-${body.clientId}-${body.purpose}` };
    };
    await agent.reconcile([{ id: "c1", slug: "personal", name: "Personal" }, { id: "c2", slug: "fixture", name: "Fixture" }]);
    expect(applied.has("/api/v1/namespaces/fixture-personal")).toBe(true);
    expect(applied.has("/api/v1/namespaces/fixture-fixture-delivery")).toBe(true);
    const jwt = applied.get("/api/v1/namespaces/fixture-fixture-delivery/secrets/openbao-jwt")!;
    expect(Buffer.from(jwt.data.jwt, "base64").toString()).toBe("jwt-for-c2-delivery");
    // One delivery identity each; the workloads namespace no longer takes an eso one, and loses any it had (AFK-2529).
    expect(asked).toHaveLength(2);
    expect(applied.has("/api/v1/namespaces/fixture-personal/secrets/openbao-jwt")).toBe(false);
    expect(removed).toContain("/api/v1/namespaces/fixture-personal/secrets/openbao-jwt");
    expect(removed).toContain("/apis/external-secrets.io/v1/namespaces/fixture-personal/secretstores/openbao");
    removed.length = 0;

    await agent.reconcile([{ id: "c1", slug: "personal", name: "Personal" }], ["c2"]);
    expect(removed.sort()).toEqual([
      "/api/v1/namespaces/fixture-fixture",
      "/api/v1/namespaces/fixture-fixture-checks",
      "/api/v1/namespaces/fixture-fixture-delivery",
    ]);
    // The checks namespace takes no JWT: two per client, as before.
    expect(applied.has("/api/v1/namespaces/fixture-personal-checks/secrets/openbao-jwt")).toBe(false);
  });
  it("deletes nothing for a board that assigns it no clients, and says what it holds as unclaimed at hello (AFK-3154)", async () => {
    const { kube, applied, removed } = fake();
    const agent = new Agent(cfg, kube);
    const hellos: any[] = [];
    agent.call = async (_o: string, route: string, body: any) => {
      if (route === "/api/cells/agent/hello") hellos.push(body);
      return route === "/api/cells/agent/hello" ? { clients: [], chart: null, commands: [] } : { jwt: "jwt" };
    };
    agent.nodeArchitectures = async () => ["arm64"];
    agent.registryDisk = async () => null;
    await agent.reconcile([{ id: "c1", slug: "personal", name: "Personal" }, { id: "c2", slug: "fixture", name: "Fixture" }], []);
    expect(agent.unclaimed).toEqual([]);
    removed.length = 0;

    // A restored board: it knows none of this cell's clients and has released none.
    await agent.apply({ clients: [], chart: undefined, commands: [] } as any);
    await agent.apply({ clients: [], released: [], commands: [] } as any);
    expect(removed.filter((p) => p.startsWith("/api/v1/namespaces/") && p.split("/").length === 5)).toEqual([]);
    expect(agent.served.size).toBe(0);
    expect(agent.unclaimedChanged()).toBe(true);
    await agent.hello();
    expect(hellos[0].unclaimed).toEqual([
      { clientId: "c1", namespaces: ["fixture-personal", "fixture-personal-checks", "fixture-personal-delivery"] },
      { clientId: "c2", namespaces: ["fixture-fixture", "fixture-fixture-checks", "fixture-fixture-delivery"] },
    ]);
    expect(agent.unclaimedChanged()).toBe(false);

    // Released explicitly, a client's namespaces go; the other's stay unclaimed.
    await agent.apply({ clients: [], released: ["c2"], commands: [] } as any);
    expect(removed.sort()).toEqual([
      "/api/v1/namespaces/fixture-fixture",
      "/api/v1/namespaces/fixture-fixture-checks",
      "/api/v1/namespaces/fixture-fixture-delivery",
    ]);
    expect(agent.unclaimed).toEqual([{ clientId: "c1", namespaces: ["fixture-personal", "fixture-personal-checks", "fixture-personal-delivery"] }]);
    expect(agent.unclaimedChanged()).toBe(true);
    // Assigned again, it is served, and nothing is unclaimed.
    await agent.apply({ clients: [{ id: "c1", slug: "personal", name: "Personal" }], released: [], commands: [] } as any);
    expect(agent.unclaimed).toEqual([]);
    expect(agent.served.has("c1")).toBe(true);
    expect(applied.has("/api/v1/namespaces/fixture-personal")).toBe(true);
  });

  it("ignores a release from before it was last given the client, whatever it remembers (AFK-3227)", async () => {
    const { kube, applied, removed } = fake();
    const call = async () => ({ jwt: "jwt" });
    const first = Object.assign(new Agent(cfg, kube), { call });
    await first.reconcile([{ id: "c1", slug: "personal", name: "Personal", since: "2026-10-28T10:00:00.000Z" }]);
    expect(applied.get("/api/v1/namespaces/fixture-personal")!.metadata.annotations[SERVED_SINCE]).toBe("2026-10-28T10:00:00.000Z");

    // Restarted, it knows only what its namespaces say: a release made before then deletes nothing.
    const agent = Object.assign(new Agent(cfg, kube), { call });
    await agent.apply({ clients: [], released: ["c1"], releasedAt: { c1: "2026-10-28T09:00:00.000Z" }, commands: [] } as any);
    await agent.apply({ clients: [], released: ["c1"], releasedAt: { c1: "2026-10-28T10:00:00.000Z" }, commands: [] } as any);
    expect(removed.filter((p) => p.split("/").length === 5)).toEqual([]);
    expect(agent.unclaimed).toEqual([{ clientId: "c1", namespaces: ["fixture-personal", "fixture-personal-checks", "fixture-personal-delivery"] }]);
    // One made since holds.
    await agent.apply({ clients: [], released: ["c1"], releasedAt: { c1: "2026-10-28T10:00:00.001Z" }, commands: [] } as any);
    expect(removed.filter((p) => p.split("/").length === 5).sort()).toEqual(["/api/v1/namespaces/fixture-personal", "/api/v1/namespaces/fixture-personal-checks", "/api/v1/namespaces/fixture-personal-delivery"]);
  });

  it("counts an unstamped namespace from when it was made, and holds a release that names no time (AFK-3227)", async () => {
    const { kube, applied, removed } = fake();
    const agent = Object.assign(new Agent(cfg, kube), { call: async () => ({ jwt: "jwt" }) });
    // An agent from before stamped nothing; the cluster says when each was made.
    await agent.reconcile([{ id: "c1", slug: "personal", name: "Personal" }, { id: "c2", slug: "fixture", name: "Fixture" }]);
    for (const b of applied.values()) if (b.kind === "Namespace") b.metadata.creationTimestamp = "2026-10-28T10:00:00Z";
    await agent.apply({ clients: [], released: ["c1"], releasedAt: { c1: "2026-10-28T09:00:00.000Z" }, commands: [] } as any);
    expect(removed.filter((p) => p.split("/").length === 5)).toEqual([]);
    await agent.apply({ clients: [], released: ["c1"], releasedAt: { c1: "2026-10-28T11:00:00.000Z" }, commands: [] } as any);
    expect(removed.filter((p) => p.split("/").length === 5).sort()).toEqual(["/api/v1/namespaces/fixture-personal", "/api/v1/namespaces/fixture-personal-checks", "/api/v1/namespaces/fixture-personal-delivery"]);
    removed.length = 0;
    // A hub from before names no time, and its release holds as it always did.
    await agent.apply({ clients: [], released: ["c2"], commands: [] } as any);
    expect(removed.filter((p) => p.split("/").length === 5).sort()).toEqual(["/api/v1/namespaces/fixture-fixture", "/api/v1/namespaces/fixture-fixture-checks", "/api/v1/namespaces/fixture-fixture-delivery"]);
  });

  it("names nothing unclaimed at a hello before its first reconcile, so its hub keeps what was said", async () => {
    const agent = new Agent(cfg, fake().kube);
    let said: any;
    agent.call = async (_o: string, _r: string, body: any) => ((said = body), { clients: [], chart: null, commands: [] });
    agent.nodeArchitectures = async () => [];
    agent.registryDisk = async () => null;
    await agent.hello();
    expect("unclaimed" in said).toBe(false);
    expect(agent.unclaimedChanged()).toBe(false);
  });

  it("re-mints each environment's eso identity, naming that environment, as it refreshes the client's (AFK-2529)", async () => {
    const { kube, applied } = fake();
    const env = { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/client": "c1", "afk.dev-squad.com/purpose": "environment" };
    applied.set("/api/v1/namespaces/fixture-shop-do-afk-2529", {
      kind: "Namespace",
      metadata: { name: "fixture-shop-do-afk-2529", labels: { ...env, "afk.dev-squad.com/product": "shop", "afk.dev-squad.com/environment": "do-afk-2529" } },
    });
    const agent = new Agent(cfg, kube);
    const asked: any[] = [];
    agent.call = async (_o: string, _route: string, body: any) => {
      asked.push(body);
      return { jwt: `jwt-for-${body.purpose}-${body.product ?? ""}-${body.environment ?? ""}` };
    };
    await agent.reconcile([{ id: "c1", slug: "personal", name: "Personal" }]);
    expect(asked).toContainEqual({ clientId: "c1", purpose: "eso", product: "shop", environment: "do-afk-2529" });
    // Never an eso identity that names no environment.
    expect(asked.filter((b) => b.purpose === "eso" && !b.environment)).toEqual([]);
    const jwt = applied.get("/api/v1/namespaces/fixture-shop-do-afk-2529/secrets/openbao-jwt")!;
    expect(Buffer.from(jwt.data.jwt, "base64").toString()).toBe("jwt-for-eso-shop-do-afk-2529");
  });

  it("logs an environment whose identity the hub refuses and refreshes the client's others all the same (AFK-11770)", async () => {
    const { kube, applied } = fake();
    const env = { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/client": "c1", "afk.dev-squad.com/purpose": "environment", "afk.dev-squad.com/product": "shop" };
    for (const e of ["do-copy-0ada684-6b47", "integration"]) {
      applied.set(`/api/v1/namespaces/fixture-shop-${e}`, { kind: "Namespace", metadata: { name: `fixture-shop-${e}`, labels: { ...env, "afk.dev-squad.com/environment": e } } });
    }
    const agent = new Agent(cfg, kube);
    agent.call = async (_o: string, _route: string, body: any) => {
      if (body.environment === "do-copy-0ada684-6b47") throw new Error("hub refused (403): shop has no do-copy-0ada684-6b47 environment");
      return { jwt: `jwt-for-${body.purpose}-${body.environment ?? ""}` };
    };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await agent.reconcile([{ id: "c1", slug: "personal", name: "Personal" }]);
      const said = out.mock.calls.map(([line]) => String(line)).join("");
      expect(said).toContain("fixture-shop-do-copy-0ada684-6b47: its secret-store identity wasn't refreshed: hub refused (403): shop has no do-copy-0ada684-6b47 environment");
    } finally {
      out.mockRestore();
    }
    expect(applied.has("/api/v1/namespaces/fixture-shop-do-copy-0ada684-6b47/secrets/openbao-jwt")).toBe(false);
    expect(Buffer.from(applied.get("/api/v1/namespaces/fixture-shop-integration/secrets/openbao-jwt")!.data.jwt, "base64").toString()).toBe("jwt-for-eso-integration");
    // The refusal fails no other refresh: the client's delivery identity is written too.
    expect(applied.has(`/api/v1/namespaces/${namespacesOf(cfg, { slug: "personal" }).delivery}/secrets/openbao-jwt`)).toBe(true);
  });

  it("has External Secrets validate an environment's store again where it isn't Ready once its fresh JWT is written (AFK-2841)", async () => {
    const { kube, applied } = fake();
    const env = { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/client": "c1", "afk.dev-squad.com/purpose": "environment" };
    const stores = new Map<string, Record<string, any>>();
    for (const [name, status] of [
      ["fixture-shop-do-afk-1", "False"],
      ["fixture-shop-do-afk-2", "True"],
    ] as const) {
      applied.set(`/api/v1/namespaces/${name}`, {
        kind: "Namespace",
        metadata: { name, labels: { ...env, "afk.dev-squad.com/product": "shop", "afk.dev-squad.com/environment": name.slice("fixture-shop-".length) } },
      });
      stores.set(`/apis/external-secrets.io/v1/namespaces/${name}/secretstores/openbao`, {
        metadata: { name: "openbao", namespace: name },
        status: { conditions: [{ type: "Ready", status, reason: status === "True" ? "Valid" : "InvalidProviderConfig" }] },
      });
    }
    const order: string[] = [];
    const patched: [string, any][] = [];
    kube.get = async (p) => stores.get(p) ?? null;
    const apply = kube.apply;
    kube.apply = async (p, body) => (order.push(`apply ${p}`), apply(p, body));
    kube.patch = async (p, body) => (order.push(`patch ${p}`), patched.push([p, body]), body);
    const agent = new Agent(cfg, kube);
    agent.call = async () => ({ jwt: "jwt" });
    await agent.reconcile([{ id: "c1", slug: "personal", name: "Personal" }]);

    const invalid = "/apis/external-secrets.io/v1/namespaces/fixture-shop-do-afk-1/secretstores/openbao";
    // Only the store that isn't Ready is changed, by an annotation alone, and after its fresh JWT.
    expect(patched.map(([p]) => p)).toEqual([invalid]);
    expect(Object.keys(patched[0][1])).toEqual(["metadata"]);
    expect(patched[0][1].metadata.annotations["force-sync"]).toMatch(/^\d+$/);
    expect(order.indexOf(`patch ${invalid}`)).toBeGreaterThan(order.indexOf("apply /api/v1/namespaces/fixture-shop-do-afk-1/secrets/openbao-jwt"));
    // A namespace whose store isn't there yet is left alone.
    stores.clear();
    patched.length = 0;
    await agent.refreshJwts({ id: "c1", slug: "personal", name: "Personal" });
    expect(patched).toEqual([]);
  });
});

describe("a session's Sandbox (AFK-639)", () => {
  const scfgEnv = {
    CELL_NAME: "fixture",
    CELL_NAMESPACE: "afk-cell-fixture",
    HUB_MACHINES: "https://machines.example.test",
    HUB_JOIN: "https://join.example.test",
    CELL_ZOT_HOST: "zot.fixture.example.test",
    CELL_CLIENT_ROLE: "afk-cell-fixture-client",
    CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "fixture" }),
    CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/cell", value: "fixture" }),
    CELL_SESSIONS: JSON.stringify({ memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
  };
  const scfg = readConfig(scfgEnv);
  const client = { id: "c1", slug: "personal", name: "Personal" };
  const session = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
  const args: SessionArgs = {
    clientId: "c1",
    session,
    name: `s-${session}`.slice(0, 42),
    job: "do",
    product: "afk",
    runnerImage: "afk/runner:689cdc740d75",
    toolchain: { image: "afk/default:689cdc740d75", uid: 1000, gid: 1000, path: "/usr/local/bin:/usr/bin:/bin" },
    resources: { requests: { cpu: "250m", memory: "4608Mi" }, limits: { cpu: "2000m", memory: "4608Mi" } },
    memoryBytes: 4608 * 1024 ** 2,
    ticket: "afkboot.abcdefghijklmnopqrstuvwxyz012345",
  };

  it("reads the sessions budget from the chart, and runs none without one", () => {
    expect(scfg.sessions).toEqual({ memoryBytes: 9 * 1024 ** 3, reserveBytes: 1536 * 1024 ** 2, storageClass: "managed-csi", disk: "16Gi" });
    expect(cfg.sessions).toBeNull();
    expect(() => sessionSandbox(cfg, client, args)).toThrow(/runs no sessions/);
    expect(bytesOf("512M")).toBe(512e6);
  });

  it("holds a client's sessions in a namespace of their own with no secret", () => {
    const m = clientManifests(scfg, client, "sessions");
    expect(m.some((x) => x.body.kind === "SecretStore" || x.body.kind === "Secret")).toBe(false);
    // Nothing reaches a session's pod, not even another client's namespace in this cell.
    expect(m.find((x) => x.body.kind === "NetworkPolicy")!.body.spec.ingress).toEqual([]);
  });

  it("holds only a count of pods, since a memory quota refuses a pod rather than letting it wait (AFK-2627)", () => {
    const quotas = clientManifests(scfg, client, "sessions").filter((x) => x.body.kind === "ResourceQuota").map((x) => x.body.spec);
    // No pool sized and no nodes read: one node's pods at Kubernetes' default (AFK-8992).
    expect(quotas.map((q) => q.hard)).toEqual([{ pods: String(NODE_PODS) }]);
  });

  it("is the toolchain image with the runner copied in, given only its ticket and the forwarder, on the cell's pool", () => {
    const sb = sessionSandbox(scfg, client, args);
    expect(sb).toMatchObject({ apiVersion: "agents.x-k8s.io/v1beta1", kind: "Sandbox", metadata: { namespace: "fixture-personal-sessions" }, spec: { operatingMode: "Running" } });
    expect(sb.spec.volumeClaimTemplates[0].spec).toMatchObject({ storageClassName: "managed-csi", resources: { requests: { storage: "16Gi" } } });
    const pod = sb.spec.podTemplate.spec;
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(pod.nodeSelector).toEqual({ "afk.dev-squad.com/cell": "fixture" });
    expect(pod.initContainers[0].image).toBe("zot.fixture.example.test/afk/runner:689cdc740d75");
    const c = pod.containers[0];
    expect(c.image).toBe("zot.fixture.example.test/afk/default:689cdc740d75");
    expect(c.resources.limits).toEqual({ cpu: "2000m", memory: "4608Mi" });
    expect(Object.fromEntries(c.env.map((e: { name: string; value: string }) => [e.name, e.value]))).toEqual({
      AFK_BOOT_TICKET: args.ticket,
      AFK_SERVER: "http://afk-cell-agent.afk-cell-fixture.svc:8083",
      AFK_RUNNER_PULL: "1",
      HOME: "/afk-disk/home",
      PATH: "/usr/local/bin:/usr/bin:/bin:/opt/afk/bin",
      // Its disk a claim of its own, which its runner reports (AFK-9717).
      AFK_DISK_CLAIM: "1",
    });
    expect(c.securityContext).toMatchObject({ runAsUser: 1000, runAsNonRoot: true, allowPrivilegeEscalation: false });
    // Nothing of the client's: no Secret is mounted, and no service account token.
    expect(pod.volumes.some((v: Record<string, unknown>) => "secret" in v)).toBe(false);
  });

  it("refuses an image outside the cell's Zot, a name not a session's, and a ticket that isn't one", () => {
    expect(() => sessionSandbox(scfg, client, { ...args, runnerImage: "evil.example/x:1 " })).toThrow(/not an image/);
    expect(() => sessionSandbox(scfg, client, { ...args, name: "afk-cell-agent" })).toThrow(/Sandbox name/);
    expect(() => sessionSandbox(scfg, client, { ...args, ticket: "nope" })).toThrow(/boot ticket/);
  });

  /** The suite's Sandbox store (AFK-7448), recording the writes the agent sends it. */
  function sandboxKube(initial: Record<string, any>[] = []) {
    const store = sandboxStore(initial);
    const calls: string[] = [];
    const kube: Kube = {
      ...store.kube,
      async create(p, body) {
        calls.push(`create ${body.metadata.name}`);
        return store.holds(p) ? store.kube.create(p, body) : body;
      },
      async patch(p, body, type) {
        calls.push(`patch ${p.split("/").pop()} ${body.spec?.operatingMode ?? ""}`);
        return store.kube.patch(p, body, type);
      },
      async remove(p) {
        calls.push(`delete ${p.split("/").pop()}`);
        await store.kube.remove(p);
      },
    };
    return { kube, calls, sandboxes: store.sandboxes };
  }

  it("is made on a session's first start, and given its new ticket and resumed after", async () => {
    const { kube, calls, sandboxes } = sandboxKube();
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    expect(await agent.startSession(args)).toEqual({ applied: "made" });
    sandboxes.get(args.name)!.spec.operatingMode = "Suspended";
    expect(await agent.startSession({ ...args, ticket: "afkboot.zyxwvutsrqponmlkjihgfedcba543210" })).toEqual({ applied: "resumed" });
    expect(calls).toEqual(["create " + args.name, `patch ${args.name} Running`]);
    const env = sandboxes.get(args.name)!.spec.podTemplate.spec.containers[0].env;
    expect(env.find((e: { name: string }) => e.name === "AFK_BOOT_TICKET").value).toBe("afkboot.zyxwvutsrqponmlkjihgfedcba543210");
  });

  it("suspends a running one before resuming it with a new ticket, since a Sandbox applies a change only as it resumes", async () => {
    const { kube, calls } = sandboxKube();
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    await agent.startSession(args);
    await agent.startSession(args);
    expect(calls).toEqual(["create " + args.name, `patch ${args.name} Suspended`, `patch ${args.name} Running`]);
  });

  it("turns a held pod spec into exactly the new one by a merge patch, nulling what the new one drops (AFK-7367)", () => {
    const held = { nodeSelector: { a: "1", b: "2" }, affinity: { podAffinity: {} }, tolerations: [{ key: "a" }], hostAliases: [] };
    const next = { nodeSelector: { b: "3" }, tolerations: [{ key: "b" }], runtimeClassName: undefined, priorityClassName: "p" };
    const patch = replacingPatch(held, next);
    expect(patch).toEqual({ nodeSelector: { a: null, b: "3" }, affinity: null, hostAliases: null, tolerations: [{ key: "b" }], priorityClassName: "p" });
    expect(mergePatch(structuredClone(held), JSON.parse(JSON.stringify(patch)))).toEqual(JSON.parse(JSON.stringify(next)));
  });

  it("resumes a Sandbox made on one pool with exactly the pod spec of the pool the cell names now, either way round (AFK-7367)", async () => {
    // The Arm pool, and the workshop pool sessions share with checks, where they pack (AFK-5535's step B).
    const arm = scfg;
    const workshop = readConfig({
      ...scfgEnv,
      CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/checks": "fixture" }),
      CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/checks", value: "fixture" }),
      CELL_CHECKS_POOL: JSON.stringify({ key: "afk.dev-squad.com/checks", value: "fixture", arch: "amd64" }),
      CELL_SESSIONS: JSON.stringify({ memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
    });
    expect(sessionSandbox(workshop, client, args).spec.podTemplate.spec.affinity).toBeDefined();
    for (const [from, to] of [[arm, workshop], [workshop, arm]]) {
      const { kube, sandboxes } = sandboxKube();
      const before = new Agent(from, kube);
      before.served.set("c1", client);
      await before.startSession(args);
      sandboxes.get(args.name)!.spec.operatingMode = "Suspended";
      // The fence switches the cell's pool, and the session comes back from its rest.
      const after = new Agent(to, kube);
      after.served.set("c1", client);
      const revived = { ...args, ticket: "afkboot.zyxwvutsrqponmlkjihgfedcba543210" };
      expect(await after.startSession(revived)).toEqual({ applied: "resumed" });
      expect(sandboxes.get(args.name)!.spec.podTemplate.spec).toEqual(sessionSandbox(to, client, revived).spec.podTemplate.spec);
    }
  });

  it("gives a held Sandbox the runner the hub names now as it resumes, though the digest it was made on is gone from the cell's Zot (AFK-5251)", async () => {
    // The cell's Zot under afk/ as its retention keeps it: the newest
    // `zot.keepReleases` (the chart's 3) tags, each release's runner a digest of its own.
    const KEEP = 3;
    const pushed: string[] = [];
    const digestOf = (tag: string) => `sha256:${tag.padEnd(64, "0")}`;
    const held = () => new Set(pushed.slice(-KEEP));
    const release = (tag: string) => pushed.push(tag);
    const verifying = readConfig({ ...scfgEnv, CELL_RELEASE_KEY: generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString() });
    const runnerRefs = (sb: Record<string, any>): string[] => {
      const pod = sb.spec.podTemplate.spec;
      return [
        ...pod.initContainers.filter((c: Record<string, any>) => c.image.includes("/afk/runner:")).map((c: Record<string, any>) => c.image),
        ...pod.volumes.filter((v: Record<string, any>) => v.image).map((v: Record<string, any>) => v.image.reference),
      ];
    };
    for (const mode of ["Running", "Suspended"] as const) {
      pushed.length = 0;
      const { kube, sandboxes } = sandboxKube();
      const agent = new Agent(verifying, kube);
      agent.served.set("c1", client);
      agent.zotDigest = async (repository, tag) => (repository.endsWith("afk/runner") && !held().has(tag) ? null : digestOf(tag));
      // Made while the hub ran 7ed646a06402, which its Sandbox names by digest.
      release("7ed646a06402");
      await agent.startSession({ ...args, runnerImage: "afk/runner:7ed646a06402" });
      expect(runnerRefs(sandboxes.get(args.name)!)).toEqual(Array(3).fill(`zot.fixture.example.test/afk/runner:7ed646a06402@${digestOf("7ed646a06402")}`));
      // Five releases later retention has pruned it, so a pod made again from
      // this spec could never pull its runner.
      for (const tag of ["5668dc14a1b2", "9a0c3e7f5d21", "c41e8b2a7f90", "e2d7f1a9b3c4", "bfd031c5e6a7"]) release(tag);
      expect(held().has("7ed646a06402")).toBe(false);
      sandboxes.get(args.name)!.spec.operatingMode = mode;
      // The hub's revive, or its next wake, names the runner it runs now.
      expect(await agent.startSession({ ...args, runnerImage: "afk/runner:bfd031c5e6a7", ticket: "afkboot.zyxwvutsrqponmlkjihgfedcba543210" })).toEqual({ applied: "resumed" });
      const refs = runnerRefs(sandboxes.get(args.name)!);
      expect(refs).toEqual(Array(3).fill(`zot.fixture.example.test/afk/runner:bfd031c5e6a7@${digestOf("bfd031c5e6a7")}`));
      expect(refs.every((r) => held().has(r.split(":")[1].split("@")[0]))).toBe(true);
      expect(sandboxes.get(args.name)!.spec.operatingMode).toBe("Running");
    }
  });

  it("reports what it holds, and suspends or deletes as the hub says", async () => {
    const other = "5a1d3c8e-2b47-4f09-9e61-7c0d4b8a2f13";
    const { kube, calls } = sandboxKube([
      sessionSandbox(scfg, client, args),
      sessionSandbox(scfg, client, { ...args, session: other, name: `s-${other}`.slice(0, 42), job: "explore", memoryBytes: 1536 * 1024 ** 2 }),
    ]);
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    const report = await agent.sessionReport();
    expect(report!.budget).toEqual({ memoryBytes: 9 * 1024 ** 3, reserveBytes: 1536 * 1024 ** 2 });
    expect(report!.sandboxes.map((s) => [s.job, s.mode])).toEqual([["do", "Running"], ["explore", "Running"]]);
    await agent.applyVerdicts([{ session, mode: "Suspended" }, { session: other, mode: "Delete" }]);
    expect(calls).toEqual([`patch ${args.name} Suspended`, `delete s-${other}`.slice(0, 49)]);
    expect(sandboxMode({ spec: { operatingMode: "Suspended" } })).toBe("Suspended");
  });

  it("applies each Sandbox's verdict on its own, so one that fails stops none after it (AFK-4339)", async () => {
    const other = "5a1d3c8e-2b47-4f09-9e61-7c0d4b8a2f13";
    const late = "f987d750-7135-493c-a3f4-7acdbd6f85fa";
    const { kube, calls } = sandboxKube([
      sessionSandbox(scfg, client, { ...args, session: other, name: `s-${other}`.slice(0, 42) }),
      sessionSandbox(scfg, client, { ...args, session: late, name: `s-${late}`.slice(0, 42) }),
    ]);
    const patch = kube.patch.bind(kube);
    kube.patch = async (p, body, type) => {
      if (p.includes(other)) throw new Error(`PATCH ${p}: 422 refused`);
      return patch(p, body, type);
    };
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    await agent.applyVerdicts([{ session: other, mode: "Suspended" }, { session: late, mode: "Suspended" }]);
    expect(calls).toEqual([`patch ${`s-${late}`.slice(0, 42)} Suspended`]);
  });

  // OOM kills (AFK-1291).
  const oomPod = (name: string, statuses: Record<string, any>) => ({
    metadata: { name, uid: `uid-${name}` },
    spec: {
      containers: [{ name: "session", resources: { limits: { memory: "4480Mi" } } }],
      initContainers: [{ name: "afk-runner" }, { name: "svc-db", resources: { limits: { memory: "768Mi" } } }],
    },
    status: statuses,
  });

  it("reads OOM kills from a pod's statuses, sidecars included, with each container's limit", () => {
    const pod = oomPod("s-1", {
      containerStatuses: [{ name: "session", state: { running: {} }, lastState: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: "2026-10-18T20:00:00Z" } } }],
      initContainerStatuses: [
        { name: "afk-runner", state: { terminated: { reason: "Completed", exitCode: 0, finishedAt: "2026-10-18T19:00:00Z" } } },
        { name: "svc-db", state: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: "2026-10-18T20:05:00Z" } }, lastState: {} },
      ],
    });
    expect(oomKillsOf(pod, session)).toEqual([
      { session, container: "session", at: "2026-10-18T20:00:00Z", limitBytes: 4480 * 1024 ** 2, exitCode: 137 },
      { session, container: "svc-db", at: "2026-10-18T20:05:00Z", limitBytes: 768 * 1024 ** 2, exitCode: 137 },
    ]);
    expect(oomKillsOf(oomPod("s-2", { containerStatuses: [{ name: "session", state: { running: {} }, lastState: {} }] }), session)).toEqual([]);
  });

  it("reports each session's OOM kill until a poll takes it, and never again after", async () => {
    const { kube } = sandboxKube([{ ...sessionSandbox(scfg, client, args), status: { conditions: [{ type: "Ready", status: "True" }] } }]);
    const killed = (at: string) => oomPod(args.name, {
      initContainerStatuses: [{ name: "svc-db", state: { running: {} }, lastState: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: at } } }],
    });
    let pod = killed("2026-10-18T20:05:00Z");
    const list = kube.list.bind(kube);
    kube.list = async (p) => (p.includes("/pods?") ? [pod] : list(p));
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    const first = (await agent.sessionReport())!;
    expect(first.oomKills).toEqual([{ session, container: "svc-db", at: "2026-10-18T20:05:00Z", limitBytes: 768 * 1024 ** 2, exitCode: 137, key: `uid-${args.name}/svc-db/2026-10-18T20:05:00Z` }]);
    // Not looked for again until a while has passed, and still sent until taken.
    pod = killed("2026-10-18T20:10:00Z");
    expect((await agent.sessionReport())!.oomKills!.map((k) => k.at)).toEqual(["2026-10-18T20:05:00Z"]);
    agent.oomKillsTaken(first.oomKills!.map((k) => k.key));
    pod = killed("2026-10-18T20:05:00Z");
    agent.oomLookedAt = 0;
    expect((await agent.sessionReport())!.oomKills).toBeUndefined();
  });

  // Pools by node (AFK-1292).
  const poolCfg = readConfig({
    CELL_NAME: "fixture",
    CELL_NAMESPACE: "afk-cell-fixture",
    HUB_MACHINES: "https://machines.example.test",
    HUB_JOIN: "https://join.example.test",
    CELL_ZOT_HOST: "zot.fixture.example.test",
    CELL_CLIENT_ROLE: "afk-cell-fixture-client",
    CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "fixture" }),
    CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/cell", value: "fixture" }),
    CELL_STEADY_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/steady": "fixture" }),
    CELL_STEADY_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/steady", value: "fixture" }),
    CELL_SESSIONS: JSON.stringify({ memory: "", reserve: "3Gi", storageClass: "managed-csi", disk: "16Gi" }),
    CELL_POOL_NODE: JSON.stringify({ memory: "11Gi", most: 2 }),
    CELL_STEADY_NODE: JSON.stringify({ memory: "12Gi", most: 1 }),
  });

  it("reads its pools' nodes from the chart, and its whole budget from them, in place of sessions.memory", () => {
    expect(poolCfg.pools).toEqual({ burst: { nodeBytes: 11 * 1024 ** 3, mostNodes: 2 }, steady: { nodeBytes: 12 * 1024 ** 3, mostNodes: 1 } });
    expect(poolCfg.sessions!.memoryBytes).toBe(34 * 1024 ** 3);
    expect(scfg.pools).toBeNull();
    expect(poolNodesOf({ memory: "" })).toBeNull();
    expect(poolNodesOf({ memory: "4Gi", most: "3" })).toEqual({ nodeBytes: 4 * 1024 ** 3, mostNodes: 3 });
  });

  it("puts a session on the pool its hub admitted it to, and says so on its Sandbox", () => {
    const steady = sessionSandbox(poolCfg, client, { ...args, job: "explore", pool: "steady" });
    expect(steady.metadata.labels[POOL_LABEL]).toBe("steady");
    expect(steady.spec.podTemplate.spec.nodeSelector).toEqual({ "afk.dev-squad.com/steady": "fixture" });
    const burst = sessionSandbox(poolCfg, client, { ...args, pool: "burst" });
    expect(burst.spec.podTemplate.spec.nodeSelector).toEqual({ "afk.dev-squad.com/cell": "fixture" });
    // A hub that names no pool, or a steady one where the chart names none, puts it on the cell's pool.
    expect(sessionSandbox(poolCfg, client, args).metadata.labels[POOL_LABEL]).toBeUndefined();
    expect(sessionSandbox(scfg, client, { ...args, pool: "steady" }).spec.podTemplate.spec.nodeSelector).toEqual({ "afk.dev-squad.com/cell": "fixture" });
  });

  it("reads a pod waiting for a node its pool is making, and a scheduled pod's node", () => {
    const places = podPlaces([
      { metadata: { name: "a" }, spec: { nodeName: "aks-1" }, status: { phase: "Running" } },
      { metadata: { name: "b" }, spec: {}, status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable" }] } },
      { metadata: { name: "c" }, spec: {}, status: { phase: "Pending" } },
    ]);
    expect(places.get("a")).toEqual({ node: "aks-1", waiting: false });
    expect(places.get("b")).toEqual({ node: null, waiting: true });
    expect(places.get("c")).toEqual({ node: null, waiting: false });
  });

  it("marks a pod no node there could take however much room freed, by the scheduler's word on it (AFK-7391)", () => {
    const pending = (name: string, message: string) => ({ metadata: { name }, spec: {}, status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message }] } });
    const places = podPlaces([
      // Incident AFK-7367's: a selector left on a resumed Sandbox that no node carried.
      pending("a", "0/6 nodes are available: 1 node(s) didn't match Pod's node affinity/selector, 5 node(s) had untolerated taint {CriticalAddonsOnly: true}. preemption: 0/6 nodes are available: 6 Preemption is not helpful for scheduling."),
      pending("b", "0/3 nodes are available: 1 Insufficient memory, 2 node(s) didn't match Pod's node affinity/selector. preemption: 0/3 nodes are available: 1 No preemption victims found for incoming pod, 2 Preemption is not helpful for scheduling."),
      pending("c", "0/2 nodes are available: 1 node(s) had untolerated taint {node.kubernetes.io/not-ready: }, 1 node(s) didn't match Pod's node affinity/selector."),
      pending("d", "0/2 nodes are available: 2 node(s) were unschedulable."),
      pending("e", "0/2 nodes are available: 2 node(s) had taint {afk.dev-squad.com/workshop: true}, that the pod didn't tolerate."),
      pending("f", ""),
    ]);
    expect(places.get("a")).toEqual({ node: null, waiting: true, nowhere: true });
    // Short of memory on a node that matches, cordoned, or tainted for a while: room that may come.
    for (const n of ["b", "c", "d", "f"]) expect(places.get(n)).toEqual({ node: null, waiting: true });
    expect(places.get("e")).toEqual({ node: null, waiting: true, nowhere: true });
  });

  it("reports a pod no node there could take as waiting for room nowhere, unless a node is being added for it (AFK-7391)", async () => {
    const other = "5a1d3c8e-2b47-4f09-9e61-7c0d4b8a2f13";
    const otherName = `s-${other}`.slice(0, 42);
    const { kube } = sandboxKube([sessionSandbox(scfg, client, args), sessionSandbox(scfg, client, { ...args, session: other, name: otherName })]);
    const list = kube.list.bind(kube);
    const mismatch = "0/6 nodes are available: 1 node(s) didn't match Pod's node affinity/selector, 5 node(s) had untolerated taint {CriticalAddonsOnly: true}.";
    kube.list = async (p) => {
      if (p.includes("/pods?")) return [args.name, otherName].map((name) => ({ metadata: { name }, spec: {}, status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: mismatch }] } }));
      if (p.includes("/events?")) return [{ reason: "TriggeredScaleUp", message: "pod triggered scale-up", involvedObject: { kind: "Pod", name: otherName }, lastTimestamp: "2026-11-16T01:04:00Z" }];
      return list(p);
    };
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    const report = (await agent.sessionReport())!;
    expect(report.sandboxes.map((s) => [s.session, s.waiting, s.nowhere])).toEqual([
      [session, "room", true],
      [other, "node", undefined],
    ]);
  });

  it("reports each pool's nodes, and each Sandbox's pool, node and wait for a node", async () => {
    const other = "5a1d3c8e-2b47-4f09-9e61-7c0d4b8a2f13";
    const talkName = `s-${other}`.slice(0, 42);
    const { kube } = sandboxKube([
      sessionSandbox(poolCfg, client, { ...args, pool: "burst" }),
      sessionSandbox(poolCfg, client, { ...args, session: other, name: talkName, job: "explore", memoryBytes: 1536 * 1024 ** 2, pool: "steady" }),
    ]);
    const list = kube.list.bind(kube);
    const asked: string[] = [];
    kube.list = async (p) => {
      if (p.startsWith("/api/v1/nodes")) {
        asked.push(decodeURIComponent(p));
        return p.includes("steady") ? [{ metadata: { name: "steady-1" } }] : [{ metadata: { name: "aks-1" } }, { metadata: { name: "aks-2" }, spec: { unschedulable: true } }];
      }
      if (p.includes("/pods?")) {
        return [
          { metadata: { name: args.name }, spec: {}, status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable" }] } },
          { metadata: { name: talkName }, spec: { nodeName: "steady-1" }, status: { phase: "Running" } },
        ];
      }
      if (p.includes("/events?")) return [{ reason: "TriggeredScaleUp", message: "pod triggered scale-up", involvedObject: { kind: "Pod", name: args.name }, lastTimestamp: "2026-11-16T01:04:00Z" }];
      return list(p);
    };
    const agent = new Agent(poolCfg, kube);
    agent.served.set("c1", client);
    const report = (await agent.sessionReport())!;
    expect(report.budget.pools).toEqual({
      burst: { nodeBytes: 11 * 1024 ** 3, mostNodes: 2, nodes: ["aks-1"] },
      steady: { nodeBytes: 12 * 1024 ** 3, mostNodes: 1, nodes: ["steady-1"] },
    });
    expect(asked).toEqual(["/api/v1/nodes?labelSelector=afk.dev-squad.com/cell=fixture", "/api/v1/nodes?labelSelector=afk.dev-squad.com/steady=fixture"]);
    expect(report.sandboxes.map((s) => [s.job, s.pool, s.node, s.waiting])).toEqual([
      ["do", "burst", null, "node"],
      ["explore", "steady", "steady-1", undefined],
    ]);
  });

  // A pod the namespace's quota refused (AFK-4374).
  const refusedEvent = (name: string, at: string, message = "pods \"s-x\" is forbidden: exceeded quota: afk-cell, requested: limits.memory=6Gi, used: limits.memory=58Gi, limited: limits.memory=60Gi") => ({
    type: "Warning",
    reason: "SandboxPodCreateFailed",
    involvedObject: { kind: "Sandbox", name },
    lastTimestamp: at,
    message,
  });

  it("reads a Sandbox's newest pod refusal since it was made, and nothing else (AFK-4374)", () => {
    const made = new Map([["a", "2026-11-02T09:00:00Z"], ["b", "2026-11-02T09:00:00Z"]]);
    const refusals = podRefusals(
      [
        refusedEvent("a", "2026-11-02T09:00:05Z", "older"),
        refusedEvent("a", "2026-11-02T09:01:00Z", "exceeded   quota:\n afk-cell"),
        refusedEvent("b", "2026-11-02T08:59:00Z"),
        { ...refusedEvent("c", "2026-11-02T09:01:00Z") },
        { ...refusedEvent("a", "2026-11-02T09:02:00Z"), type: "Normal" },
        { ...refusedEvent("a", "2026-11-02T09:02:00Z"), involvedObject: { kind: "Pod", name: "a" } },
      ],
      made,
    );
    expect([...refusals]).toEqual([["a", { message: "exceeded quota: afk-cell", at: Date.parse("2026-11-02T09:01:00Z") }]]);
  });

  it("reports why a session's pod was refused, where its Sandbox has no pod and isn't ready (AFK-4374)", async () => {
    const other = "5a1d3c8e-2b47-4f09-9e61-7c0d4b8a2f13";
    const otherName = `s-${other}`.slice(0, 42);
    const refused = { ...sessionSandbox(scfg, client, args) };
    refused.metadata = { ...refused.metadata, creationTimestamp: "2026-11-02T09:00:00Z" };
    const ready = { ...sessionSandbox(scfg, client, { ...args, session: other, name: otherName }) };
    ready.metadata = { ...ready.metadata, creationTimestamp: "2026-11-02T09:00:00Z" };
    ready.status = { conditions: [{ type: "Ready", status: "True" }] };
    const { kube, sandboxes } = sandboxKube([refused, ready]);
    const list = kube.list.bind(kube);
    const asked: string[] = [];
    kube.list = async (p) => {
      if (p.includes("/events?")) {
        asked.push(decodeURIComponent(p));
        return [refusedEvent(args.name, "2026-11-02T09:00:30Z"), refusedEvent(otherName, "2026-11-02T09:00:30Z")];
      }
      return list(p);
    };
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    const report = (await agent.sessionReport())!;
    expect(report.sandboxes.map((s) => [s.session, s.refused, s.refusedAt])).toEqual([
      [session, expect.stringMatching(/^pods "s-x" is forbidden: exceeded quota: afk-cell/), Date.parse("2026-11-02T09:00:30Z")],
      [other, undefined, undefined],
    ]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/\/events\?fieldSelector=involvedObject\.kind=Sandbox,type=Warning,reason=SandboxPodCreateFailed$/);
    // Every session Sandbox ready: no events read at all.
    asked.length = 0;
    sandboxes.get(args.name)!.status = { conditions: [{ type: "Ready", status: "True" }] };
    expect((await agent.sessionReport())!.sandboxes.every((s) => s.refused === undefined)).toBe(true);
    expect(asked).toEqual([]);
  });

  it("reports a session's pod stuck on an image that won't pull, where its Sandbox isn't ready, and nothing once it is (AFK-9570)", async () => {
    const booting = { ...sessionSandbox(scfg, client, args) };
    booting.metadata = { ...booting.metadata, creationTimestamp: "2026-11-23T13:26:00Z" };
    const { kube, sandboxes } = sandboxKube([booting]);
    const list = kube.list.bind(kube);
    const listed: string[] = [];
    const pod = (waiting: Record<string, string> | null) => ({
      metadata: { name: args.name, creationTimestamp: "2026-11-23T13:26:01Z" },
      status: {
        conditions: [{ type: "Ready", status: "False", lastTransitionTime: "2026-11-23T13:26:02Z" }],
        containerStatuses: [{ name: "runner", state: waiting ? { waiting } : { running: {} } }],
      },
    });
    let state: Record<string, string> | null = { reason: "ErrImagePull", message: "failed to pull and unpack image: not found" };
    kube.list = async (p) => {
      if (p.includes("/pods?")) return (listed.push(decodeURIComponent(p)), [pod(state)]);
      return list(p);
    };
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    expect((await agent.sessionReport())!.sandboxes.map((s) => [s.session, s.stuck])).toEqual([
      [session, { container: "runner", reason: "ErrImagePull", message: "failed to pull and unpack image: not found", since: "2026-11-23T13:26:02Z" }],
    ]);
    expect(listed).toEqual([`/api/v1/namespaces/${namespacesOf(scfg, client).sessions}/pods?labelSelector=app=afk-session`]);
    // Pulling, then running: nothing stuck.
    state = null;
    expect((await agent.sessionReport())!.sandboxes.map((s) => s.stuck)).toEqual([undefined]);
    // Every session Sandbox ready: nothing stuck, whatever its pod says.
    state = { reason: "CrashLoopBackOff", message: "" };
    sandboxes.get(args.name)!.status = { conditions: [{ type: "Ready", status: "True" }] };
    expect((await agent.sessionReport())!.sandboxes.map((s) => s.stuck)).toEqual([undefined]);
  });

  // A claim the cloud wouldn't make a volume for (AFK-5153).
  const diskEvent = (claim: string, first: string, last: string, message: string) => ({
    type: "Warning",
    reason: "ProvisioningFailed",
    involvedObject: { kind: "PersistentVolumeClaim", name: claim },
    firstTimestamp: first,
    lastTimestamp: last,
    message,
  });
  const quota = 'failed to provision volume with StorageClass "csi-cinder-high-speed-gen2": rpc error: code = Internal desc = CreateVolume failed with error Expected HTTP response code [202] when accessing [POST .../volumes], but got 413 instead';
  const throttled = "failed to provision volume: could not renew token: Too many requests have been sent in a given amount of time";

  it("reads a disk's refusal at once where it is a quota's, and a throttle's only once it has gone on for minutes (AFK-5153)", () => {
    const now = Date.parse("2026-11-05T10:10:00Z");
    const pending = new Map([["disk-a", "2026-11-05T10:00:00Z"], ["disk-b", "2026-11-05T10:09:00Z"], ["disk-c", "2026-11-05T10:00:00Z"], ["disk-d", "2026-11-05T10:09:00Z"]]);
    const refusals = diskRefusals(
      [
        diskEvent("disk-a", "2026-11-05T10:09:30Z", "2026-11-05T10:09:40Z", quota),
        diskEvent("disk-b", "2026-11-05T10:09:10Z", "2026-11-05T10:09:50Z", throttled),
        diskEvent("disk-c", "2026-11-05T10:01:00Z", "2026-11-05T10:09:00Z", throttled),
        // An earlier claim's of the same name, and one not Pending: passed over.
        diskEvent("disk-d", "2026-11-05T08:00:00Z", "2026-11-05T08:05:00Z", quota),
        diskEvent("disk-e", "2026-11-05T10:09:00Z", "2026-11-05T10:09:00Z", quota),
        { ...diskEvent("disk-b", "2026-11-05T10:09:10Z", "2026-11-05T10:09:50Z", quota), type: "Normal" },
      ],
      pending,
      now,
    );
    expect(DISK_REFUSED_FOR_MS).toBe(5 * 60_000);
    expect([...refusals]).toEqual([
      ["a", { message: quota.slice(0, 300), at: Date.parse("2026-11-05T10:09:40Z") }],
      ["c", { message: throttled, at: Date.parse("2026-11-05T10:09:00Z") }],
    ]);
  });

  it("reports a session's disk refused, where its claim is Pending and its Sandbox isn't ready (AFK-5153)", async () => {
    const pending = { ...sessionSandbox(scfg, client, args) };
    pending.metadata = { ...pending.metadata, creationTimestamp: "2026-11-05T10:00:00Z" };
    const { kube } = sandboxKube([pending]);
    const list = kube.list.bind(kube);
    const get = kube.get.bind(kube);
    const asked: string[] = [];
    let phase = "Pending";
    kube.get = async (p) => (p.includes("/persistentvolumeclaims/") ? (asked.push(p), { metadata: { name: p.split("/").pop(), creationTimestamp: "2026-11-05T10:00:01Z" }, status: { phase } }) : get(p));
    kube.list = async (p) => {
      if (p.includes("/events?") && decodeURIComponent(p).includes("PersistentVolumeClaim")) return [diskEvent(`disk-${args.name}`, "2026-11-05T10:00:05Z", "2026-11-05T10:00:30Z", quota)];
      return list(p);
    };
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    const report = (await agent.sessionReport())!;
    expect(asked).toEqual([`/api/v1/namespaces/${namespacesOf(scfg, client).sessions}/persistentvolumeclaims/disk-${args.name}`]);
    expect(report.sandboxes.map((s) => [s.session, s.refused, s.refusedAt, s.refusedDisk])).toEqual([[session, quota.slice(0, 300), Date.parse("2026-11-05T10:00:30Z"), true]]);
    // Bound since: nothing refused.
    phase = "Bound";
    expect((await agent.sessionReport())!.sandboxes.map((s) => s.refusedDisk)).toEqual([undefined]);
  });

  it("reports no refusal where it can't read events, as a fence from before their grant (AFK-4374)", async () => {
    const { kube } = sandboxKube([sessionSandbox(scfg, client, args)]);
    const list = kube.list.bind(kube);
    kube.list = async (p) => {
      if (p.includes("/events?")) throw new Error("403 Forbidden");
      return list(p);
    };
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    expect((await agent.sessionReport())!.sandboxes.map((s) => s.refused)).toEqual([undefined]);
  });

  it("reports no pools where the chart sizes none", async () => {
    const { kube } = sandboxKube([sessionSandbox(scfg, client, args)]);
    const report = (await new Agent(scfg, kube).sessionReport())!;
    expect(report.budget.pools).toBeUndefined();
  });

  // Warm pools (AFK-966).
  const order: WarmOrder = {
    clientId: "c1",
    pool: "warm-conversation",
    replicas: 1,
    runnerImage: "afk/runner:689cdc740d75",
    toolchain: { image: "afk/default:689cdc740d75", uid: 1000, gid: 1000, path: "/usr/local/bin:/usr/bin:/bin" },
    resources: { requests: { cpu: "100m", memory: "1536Mi" }, limits: { cpu: "1000m", memory: "1536Mi" } },
    memoryBytes: 1536 * 1024 ** 2,
  };
  const talk = { ...args, job: "explore", resources: order.resources, memoryBytes: order.memoryBytes, warm: "warm-conversation" };

  it("keeps a warm pool's pods ready with no ticket, reading it from their annotations once claimed, in the cell's own network policy", () => {
    const { template, pool } = warmPool(scfg, client, order);
    expect(template).toMatchObject({ kind: "SandboxTemplate", metadata: { name: "warm-conversation", namespace: "fixture-personal-sessions" } });
    // agent-sandbox's managed policy would put public resolvers in the pod and a policy beside the cell's.
    expect(template.spec.networkPolicyManagement).toBe("Unmanaged");
    expect(template.spec.envVarsInjectionPolicy).toBe("Disallowed");
    const pod = template.spec.podTemplate;
    expect(pod.metadata.labels).toMatchObject({ app: "afk-session", "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/client": "c1" });
    const env = Object.fromEntries(pod.spec.containers[0].env.map((e: { name: string; value: string }) => [e.name, e.value]));
    expect(env.AFK_BOOT_TICKET).toBeUndefined();
    expect(env.AFK_BOOT_TICKET_FILE).toBe("/afk-pod/annotations");
    expect(pod.spec.volumes).toContainEqual({ name: "pod-info", downwardAPI: { items: [{ path: "annotations", fieldRef: { fieldPath: "metadata.annotations" } }] } });
    expect(pod.spec.containers[0].resources.limits).toEqual({ cpu: "1000m", memory: "1536Mi" });
    expect(pool).toMatchObject({ kind: "SandboxWarmPool", spec: { replicas: 1, sandboxTemplateRef: { name: "warm-conversation" }, updateStrategy: { type: "Recreate" } } });
    expect(TICKET_ANNOTATION).toBe("afk.dev-squad.com/boot-ticket");
  });

  it("refuses a warm pool named as anything else, or with images outside the cell's Zot", () => {
    expect(() => warmPool(scfg, client, { ...order, pool: "afk-cell-agent" })).toThrow(/warm pool's name/);
    expect(() => warmPool(scfg, client, { ...order, toolchain: { ...order.toolchain, image: "evil.example/x:1 " } })).toThrow(/not an image/);
    expect(() => sessionClaim(scfg, client, { ...talk, warm: "nope" })).toThrow(/warm pool's name/);
  });

  /** Pools and templates by `<kind>:<name>`; Sandboxes and claims in the suite's store (AFK-7448), with a stand-in for the controller's bind. */
  function warmKube(controller = { binds: true }) {
    const objects = new Map<string, Record<string, any>>();
    const store = sandboxStore([
      {
        metadata: {
          name: "warm-conversation-ab12c",
          labels: { "agents.x-k8s.io/launch-type": "warm" },
          ownerReferences: [{ controller: true, kind: "SandboxWarmPool", name: "warm-conversation" }],
        },
        spec: { operatingMode: "Running" },
        status: { conditions: [{ type: "Ready", status: "True" }] },
      },
    ]);
    const calls: string[] = [];
    const kind = (p: string) => (p.includes("/sandboxclaims") ? "claim" : p.includes("/sandboxwarmpools") ? "pool" : p.includes("/sandboxtemplates") ? "template" : "sandbox");
    const key = (p: string) => `${kind(p)}:${p.split("?")[0].split("/").pop()}`;
    const kube: Kube = {
      async get(p) {
        if (!store.holds(p)) return objects.get(key(p)) ?? null;
        const o = await store.kube.get(p);
        // agent-sandbox adopting a warm Sandbox for a claim it is asked for.
        if (o && kind(p) === "claim" && !o.status && controller.binds) {
          const warm = store.sandboxes.get("warm-conversation-ab12c")!;
          warm.metadata.ownerReferences = [{ controller: true, kind: "SandboxClaim", name: o.metadata.name }];
          store.claims.get(o.metadata.name)!.status = { sandbox: { name: warm.metadata.name } };
          return store.kube.get(p);
        }
        return o;
      },
      async apply(p, body) {
        calls.push(`apply ${key(p)}`);
        objects.set(key(p), body);
        return body;
      },
      async create(p, body) {
        calls.push(`create ${kind(p)}:${body.metadata.name}`);
        if (store.holds(p)) return store.kube.create(p, body);
        objects.set(`${kind(p)}:${body.metadata.name}`, body);
        return body;
      },
      async patch(p, body, type) {
        calls.push(`patch ${key(p)}`);
        return store.kube.patch(p, body, type);
      },
      async remove(p) {
        calls.push(`delete ${key(p)}`);
        if (store.holds(p)) await store.kube.remove(p);
        else objects.delete(key(p));
      },
      async text() {
        return "";
      },
      async list(p) {
        if (store.holds(p)) return store.kube.list(p);
        const want = kind(p);
        return [...objects.entries()].filter(([k]) => k.startsWith(`${want}:`)).map(([, o]) => o);
      },
    };
    return { kube, calls, objects, store };
  }

  it("reports a pool's ready pods, claims one for a conversation with its ticket, and labels it the session's", async () => {
    const { kube, calls, objects, store } = warmKube();
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    expect((await agent.sessionReport())!.warm).toEqual([{ clientId: "c1", pool: "warm-conversation", ready: 1, total: 1 }]);
    expect(await agent.startSession(talk)).toEqual({ applied: "claimed" });
    const claim = store.claims.get(args.name)!;
    expect(claim.spec).toEqual({
      warmPoolRef: { name: "warm-conversation" },
      additionalPodMetadata: { labels: { "afk.dev-squad.com/session": session }, annotations: { [TICKET_ANNOTATION]: args.ticket } },
    });
    const sb = store.sandboxes.get("warm-conversation-ab12c")!;
    expect(sb.metadata.labels).toMatchObject({ "afk.dev-squad.com/session": session, "afk.dev-squad.com/job": "explore" });
    const report = (await agent.sessionReport())!;
    expect(report.warm).toEqual([]);
    expect(report.sandboxes).toEqual([{ session, job: "explore", mode: "Running", memoryBytes: order.memoryBytes, warm: true, node: null }]);
    // A rest suspends it, and a revive gives it its new ticket in its pod's spec, leaving its metadata to its claim.
    await agent.applyVerdicts([{ session, mode: "Suspended" }]);
    calls.length = 0;
    expect(await agent.startSession({ ...talk, ticket: "afkboot.zyxwvutsrqponmlkjihgfedcba543210" })).toEqual({ applied: "resumed" });
    expect(calls).toEqual(["patch sandbox:warm-conversation-ab12c"]);
    expect(sb.spec.podTemplate.metadata).toBeUndefined();
    expect(sb.spec.podTemplate.spec.containers[0].env).toContainEqual({ name: "AFK_BOOT_TICKET", value: "afkboot.zyxwvutsrqponmlkjihgfedcba543210" });
    // Deleting it goes through its claim, which would otherwise make it again.
    calls.length = 0;
    await agent.applyVerdicts([{ session, mode: "Delete" }]);
    expect(calls).toEqual([`delete claim:${args.name}`, "delete sandbox:warm-conversation-ab12c"]);
  });

  it("resumes a claimed Sandbox whose warm pod was made on another pool with exactly the pod spec the cell names now (AFK-7367)", async () => {
    const { kube, store } = warmKube();
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    await agent.startSession(talk);
    const sb = store.sandboxes.get("warm-conversation-ab12c")!;
    // Its warm pool's template placed it on the workshop pool, packed beside the cell's other sessions.
    sb.spec.podTemplate = {
      metadata: { labels: { app: "afk-session" } },
      spec: {
        ...warmPool(scfg, client, order).template.spec.podTemplate.spec,
        nodeSelector: { "afk.dev-squad.com/checks": "fixture" },
        tolerations: [{ key: "afk.dev-squad.com/checks", operator: "Equal", value: "fixture", effect: "NoSchedule" }],
        affinity: { podAffinity: {} },
      },
    };
    await agent.applyVerdicts([{ session, mode: "Suspended" }]);
    const revived = { ...talk, ticket: "afkboot.zyxwvutsrqponmlkjihgfedcba543210" };
    expect(await agent.startSession(revived)).toEqual({ applied: "resumed" });
    expect(sb.spec.podTemplate.spec).toEqual(sessionSandbox(scfg, client, revived).spec.podTemplate.spec);
    expect(sb.spec.podTemplate.metadata).toEqual({ labels: { app: "afk-session" } });
  });

  it("deletes a claim it gave up on, so one the controller binds later holds no pod (AFK-1740)", async () => {
    const controller = { binds: false };
    const { kube, calls, objects, store } = warmKube(controller);
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    agent.claimWaitMs = 1_200;
    await expect(agent.startSession(talk)).rejects.toThrow(/no Sandbox came for .* in a minute/);
    expect(calls).toEqual([`create claim:${args.name}`, `delete claim:${args.name}`]);
    expect(store.claims.has(args.name)).toBe(false);
    // The controller comes back: there is no claim left for it to bind, and the warm pod stays the pool's.
    controller.binds = true;
    const report = (await agent.sessionReport())!;
    expect(report.warm).toEqual([{ clientId: "c1", pool: "warm-conversation", ready: 1, total: 1 }]);
    expect(agent.claiming.size).toBe(0);
  });

  it("answers a claim that bound nothing as unclaimed, with what the controller set on it, where the hub starts it cold (AFK-3956)", async () => {
    const controller = { binds: false };
    const { kube, calls, objects, store } = warmKube(controller);
    const get = kube.get;
    // agent-sandbox v1.0.6 on a claim whose pool has gone.
    kube.get = async (p) => {
      const o = await get(p);
      if (o && p.includes("/sandboxclaims/")) o.status = { conditions: [{ type: "Ready", status: "False", reason: "WarmPoolNotFound", message: "warm pool warm-conversation not found" }] };
      return o;
    };
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    agent.claimWaitMs = 1_200;
    const started = await agent.startSession({ ...talk, unclaimed: "cold" });
    expect(started).toEqual({ applied: "unclaimed", claim: `${namespacesOf(scfg, client).sessions}/${args.name}`, reason: "Ready: WarmPoolNotFound (warm pool warm-conversation not found)" });
    expect(calls).toEqual([`create claim:${args.name}`, `delete claim:${args.name}`]);
    expect(store.claims.has(args.name)).toBe(false);
    expect(agent.claiming.size).toBe(0);
    // A hub from before it isn't told unclaimed, and fails the start, saying why.
    await expect(agent.startSession(talk)).rejects.toThrow(/no Sandbox came for .* in a minute: Ready: WarmPoolNotFound/);
  });

  it("reads a claim's conditions as the controller set them", () => {
    expect(claimReason(null)).toBeNull();
    expect(claimReason({ status: {} })).toBeNull();
    expect(claimReason({ status: { conditions: [{ type: "Ready", status: "True", reason: "Bound" }] } })).toBeNull();
    expect(claimReason({ status: { conditions: [{ type: "Ready", status: "False", reason: "Pending" }, { type: "Other", status: "Unknown", message: "waiting" }] } })).toBe("Ready: Pending; Other: (waiting)");
  });

  it("deletes a claim and the Sandbox it bound where the start fails after the bind", async () => {
    const { kube, calls, objects, store } = warmKube();
    kube.patch = async () => {
      throw new Error("PATCH 500");
    };
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    await expect(agent.startSession(talk)).rejects.toThrow(/PATCH 500/);
    expect(calls).toEqual([`create claim:${args.name}`, `delete claim:${args.name}`, "delete sandbox:warm-conversation-ab12c"]);
    expect(objects.size + store.sandboxes.size + store.claims.size).toBe(0);
  });

  it("deletes an orphaned claim that bound after its start failed, and keeps a suspended session's (AFK-1740)", async () => {
    const controller = { binds: true };
    const { kube, calls, objects, store } = warmKube(controller);
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    const now = Date.parse("2026-10-22T12:00:00Z");
    const claim = (name: string, s: string, at: number) => {
      const c = sessionClaim(scfg, client, { ...talk, name, session: s, warm: "warm-conversation" });
      c.metadata.creationTimestamp = new Date(at).toISOString();
      store.claims.set(name, c);
    };
    // A claim the controller bound after its start gave up: its Sandbox carries no session's label.
    claim(args.name, session, now - 30 * 60_000);
    await kube.get(agent.claimPath(namespacesOf(scfg, client).sessions, args.name));
    controller.binds = false;
    // A suspended session's claim, its Sandbox labelled as the session's.
    const kept = "22222222-2222-4222-8222-222222222222";
    claim("s-22222222-kept", kept, now - 60 * 60_000);
    store.claims.set("s-22222222-kept", { ...store.claims.get("s-22222222-kept")!, status: { sandbox: { name: "warm-conversation-kept1" } } });
    store.sandboxes.set("warm-conversation-kept1", {
      metadata: { name: "warm-conversation-kept1", labels: { "afk.dev-squad.com/session": kept }, ownerReferences: [{ controller: true, kind: "SandboxClaim", name: "s-22222222-kept" }] },
      spec: { operatingMode: "Suspended" },
    });
    // A claim younger than a start would wait, and one a start is waiting on now.
    claim("s-33333333-young", "33333333-3333-4333-8333-333333333333", now - 30_000);
    claim("s-44444444-claiming", "44444444-4444-4444-8444-444444444444", now - 30 * 60_000);
    agent.claiming.set(`${namespacesOf(scfg, client).sessions}/s-44444444-claiming`, "warm-conversation");
    calls.length = 0;
    await agent.releaseOrphanClaims(now);
    expect(calls).toEqual([`delete claim:${args.name}`, "delete sandbox:warm-conversation-ab12c"]);
    expect([...store.claims.keys()].sort()).toEqual(["s-22222222-kept", "s-33333333-young", "s-44444444-claiming"]);
    // Looked for again only after fifteen seconds.
    agent.claiming.clear();
    calls.length = 0;
    await agent.releaseOrphanClaims(now + 1_000);
    expect(calls).toEqual([]);
    await agent.releaseOrphanClaims(now + 15_000);
    expect(calls).toEqual(["delete claim:s-44444444-claiming"]);
  });

  it("applies the pools the hub orders, once until they change, and removes those it no longer names", async () => {
    const { kube, calls } = warmKube();
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    await agent.reconcileWarm([order]);
    await agent.reconcileWarm([order]);
    expect(calls).toEqual(["apply template:warm-conversation", "apply pool:warm-conversation"]);
    calls.length = 0;
    await agent.reconcileWarm([{ ...order, replicas: 0 }]);
    expect(calls).toEqual(["delete pool:warm-conversation", "delete template:warm-conversation"]);
  });

  it("keeps a pool and its template while a claim of its own is in flight on it, whatever the orders say (AFK-3956)", async () => {
    const { kube, calls } = warmKube();
    const agent = new Agent(scfg, kube);
    agent.served.set("c1", client);
    await agent.reconcileWarm([order]);
    calls.length = 0;
    agent.claiming.set(`${namespacesOf(scfg, client).sessions}/${args.name}`, "warm-conversation");
    await agent.reconcileWarm([{ ...order, replicas: 0 }]);
    await agent.reconcileWarm([]);
    expect(calls).toEqual([]);
    // Bound or given up, the claim is no longer in flight, and the orders have their way.
    agent.claiming.clear();
    await agent.reconcileWarm([]);
    expect(calls).toEqual(["delete pool:warm-conversation", "delete template:warm-conversation"]);
  });
});

describe("a check's images (AFK-812)", () => {
  it("come through the cell's Zot, each under its registry's mirror", () => {
    expect(mirrorImage(cfg, "alpine:3")).toBe("zot.fixture.example.test/mirror/docker.io/library/alpine:3");
    expect(mirrorImage(cfg, "postgres:17-alpine")).toBe("zot.fixture.example.test/mirror/docker.io/library/postgres:17-alpine");
    expect(mirrorImage(cfg, "hashicorp/terraform:1.16.5")).toBe("zot.fixture.example.test/mirror/docker.io/hashicorp/terraform:1.16.5");
    expect(mirrorImage(cfg, "docker.io/library/node:24-alpine@sha256:ab")).toBe("zot.fixture.example.test/mirror/docker.io/library/node:24-alpine@sha256:ab");
    expect(mirrorImage(cfg, "mcr.microsoft.com/devcontainers/javascript-node:24-bookworm")).toBe(
      "zot.fixture.example.test/mirror/mcr.microsoft.com/devcontainers/javascript-node:24-bookworm",
    );
    expect(mirrorImage(cfg, "zot.fixture.example.test/afk/runner:abc")).toBe("zot.fixture.example.test/afk/runner:abc");
  });

  it("are refused from a registry the cell doesn't mirror", () => {
    expect(() => mirrorImage(cfg, "registry.example.com/x:1")).toThrow(/doesn't mirror: name an image on docker.io, ghcr.io, mcr.microsoft.com, public.ecr.aws, quay.io, registry.k8s.io/);
    expect(() => mirrorImage(cfg, "zot.other.example.test/afk/runner:abc")).toThrow(/doesn't mirror/);
  });
});

describe("a check's pod (AFK-812)", () => {
  const client = { id: "c1", slug: "personal", name: "Personal" };
  const args: CheckArgs = {
    clientId: "c1",
    name: "afk-check-0a1b2c3d",
    image: "alpine:3",
    run: "test -s README.md",
    setup: "set -e\napk add curl",
    setupImage: "alpine:3",
    env: { CI: "1", AFK_CHECK: "readme", WEB_HOST: "web" },
    memoryBytes: 512 * 1024 ** 2,
    cpuMillis: 1500,
    setupMemoryBytes: 1024 ** 3,
    setupCpuMillis: null,
    timeoutMs: 120_000,
    services: [
      {
        name: "web",
        image: "busybox:1.36",
        command: ["httpd", "-f", "-p", "8080"],
        env: { A: "b" },
        ports: [8080],
        files: [{ target: "/www/extra.txt", source: "web/extra.txt" }],
        aliases: ["site"],
        health: "wget -qO- http://127.0.0.1:8080/",
        memoryBytes: 64 * 1024 ** 2,
        cpuMillis: null,
      },
    ],
    tree: "t".repeat(32),
    repos: [{ name: "fixture", tree: "r".repeat(32) }],
  };

  it("fetches the trees, runs setup, starts services as sidecars, then the check, in the client's checks namespace", () => {
    const pod = checkPod(cfg, client, args);
    expect(pod.metadata.namespace).toBe("fixture-personal-checks");
    expect(pod.metadata.labels["afk.dev-squad.com/task"]).toBe("check");
    const init = pod.spec.initContainers;
    expect(init.map((c: any) => c.name)).toEqual(["tree", "setup", "svc-web"]);
    expect(init[0].command[2]).toContain(`http://afk-cell-agent.afk-cell-fixture.svc:8082/trees/${args.tree}`);
    expect(init[0].command[2]).toContain("?packed=gzip\" /repos/fixture repos/fixture\n");
    expect(init[2]).toMatchObject({ restartPolicy: "Always", args: ["httpd", "-f", "-p", "8080"], image: "zot.fixture.example.test/mirror/docker.io/library/busybox:1.36" });
    expect(init[2].volumeMounts).toEqual([{ name: "work", mountPath: "/www/extra.txt", subPath: "web/extra.txt", readOnly: true }]);
    expect(init[2].startupProbe.exec.command).toEqual(["sh", "-c", "wget -qO- http://127.0.0.1:8080/"]);
    expect(pod.spec.hostAliases).toEqual([{ ip: "127.0.0.1", hostnames: ["web", "site"] }]);
    const check = pod.spec.containers[0];
    expect(check.command.slice(3)).toEqual(["check", "test -s README.md"]);
    expect(check.volumeMounts).toContainEqual({ name: "repo-fixture", mountPath: "/repos/fixture", readOnly: true });
  });

  it("names the cell's Zot to the check, which a check's own env can't change (AFK-1028)", () => {
    const pod = checkPod(cfg, client, { ...args, env: { ...args.env, AFK_CELL_ZOT: "evil.example" } });
    const env = pod.spec.containers[0].env.filter((e: any) => e.name === "AFK_CELL_ZOT");
    expect(env).toEqual([{ name: "AFK_CELL_ZOT", value: "zot.fixture.example.test" }]);
  });

  /** The check pods' own pool (AFK-4739), where a container naming no cpu asks one CPU (AFK-4435, AFK-5387). */
  const onPool = { nodeSelector: {}, toleration: { key: "afk.dev-squad.com/checks", value: "fixture" }, arch: "amd64" };
  const pooled = (a: typeof args) => checkPod(cfg, client, a, { net: null, gatewayCa: null, handBack: null, keep: null, outputs: null, onPool });

  it("holds each step to its memory and CPU, as request and limit", () => {
    const pod = pooled(args);
    expect(pod.spec.containers[0].resources).toEqual({ requests: { cpu: "1500m", memory: String(512 * 1024 ** 2) }, limits: { cpu: "1500m", memory: String(512 * 1024 ** 2) } });
    // Setup names no cpu, so it asks one CPU as request and limit (AFK-4435).
    expect(pod.spec.initContainers[1].resources).toEqual({ requests: { cpu: "1000m", memory: String(1024 ** 3) }, limits: { cpu: "1000m", memory: String(1024 ** 3) } });
  });

  it("gives a container naming no cpu one CPU as request and limit on the checks pool, but a record run's the small request it had (AFK-4435)", () => {
    const pod = pooled({ ...args, cpuMillis: null });
    expect(pod.spec.containers[0].resources).toEqual({ requests: { cpu: "1000m", memory: String(512 * 1024 ** 2) }, limits: { cpu: "1000m", memory: String(512 * 1024 ** 2) } });
    const named = pooled({ ...args, cpuMillis: 300, setupCpuMillis: 400 });
    expect(named.spec.containers[0].resources.limits.cpu).toBe("300m");
    expect(named.spec.initContainers[1].resources.limits.cpu).toBe("400m");
    expect(CHECK_CPU_MILLIS).toBe(1000);
  });

  it("gives a container naming no cpu on the cell's own pool the small request and no limit, as a cell with no checks pool does (AFK-5387)", () => {
    const pod = checkPod(cfg, client, { ...args, cpuMillis: null });
    expect(pod.spec.containers[0].resources).toEqual({ requests: { cpu: "250m", memory: String(512 * 1024 ** 2) }, limits: { memory: String(512 * 1024 ** 2) } });
    expect(pod.spec.initContainers[1].resources).toEqual({ requests: { cpu: "250m", memory: String(1024 ** 3) }, limits: { memory: String(1024 ** 3) } });
    // A cpu the file names holds wherever the pod runs.
    expect(checkPod(cfg, client, args).spec.containers[0].resources.limits.cpu).toBe("1500m");
  });

  it("mounts no secret and no service account token, and lands only on the cell's pool", () => {
    const pod = checkPod({ ...cfg, nodeSelector: { "afk.dev-squad.com/cell": "fixture" }, toleration: { key: "afk.dev-squad.com/cell", value: "fixture" } }, client, args);
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(pod.spec.volumes.every((v: any) => Object.keys(v).sort().join() === "emptyDir,name")).toBe(true);
    expect(JSON.stringify(pod)).not.toMatch(/secretKeyRef|secretName|hostPath/);
    expect(pod.spec.nodeSelector).toEqual({ "afk.dev-squad.com/cell": "fixture" });
    expect(pod.spec.tolerations[0]).toMatchObject({ key: "afk.dev-squad.com/cell", effect: "NoSchedule" });
  });

  it("refuses a name or a tree that isn't one the hub would send", () => {
    expect(() => checkPod(cfg, client, { ...args, name: "kube-proxy" })).toThrow(/not a check pod's name/);
    expect(() => checkPod(cfg, client, { ...args, tree: "../x" })).toThrow(/not a token/);
  });

  it("reads how it ended, and when it can't get on", () => {
    const failed = {
      status: {
        phase: "Failed",
        initContainerStatuses: [
          { name: "tree", state: { terminated: { exitCode: 0 } } },
          { name: "setup", state: { terminated: { exitCode: 0, reason: "Completed" } } },
        ],
        containerStatuses: [{ name: "check", state: { terminated: { exitCode: 137, reason: "OOMKilled" } } }],
      },
    };
    expect(stepOf(failed, "check", "out")).toEqual({ code: 137, reason: "OOMKilled", output: "out" });
    const late = { status: { phase: "Failed", reason: "DeadlineExceeded", containerStatuses: [{ name: "check", state: { terminated: { exitCode: 137, reason: "Error" } } }] } };
    expect(stepOf(late, "check", "")!.reason).toBe("DeadlineExceeded");
    expect(stuck({ status: { initContainerStatuses: [{ name: "tree", state: { waiting: { reason: "ImagePullBackOff", message: "not found" } } }] } })).toMatch(/ImagePullBackOff/);
    expect(stuck({ status: { initContainerStatuses: [{ name: "svc-web", restartCount: 1, state: { running: {} } }] } })).toMatch(/service web never passed/);
    expect(stuck({ status: { initContainerStatuses: [{ name: "forwarder", restartCount: 1, state: { running: {} } }] } })).toMatch(/forwarder to the gateway never answered/);
    expect(stuck({ status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False" }] } })).toBeNull();
  });
});

describe("a cell's wildcard from its hub (AFK-813)", () => {
  function selfSigned(cn: string): { certificate: string; key: string } {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-wildcard-"));
    try {
      execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", `/CN=${cn}`, "-keyout", path.join(dir, "k"), "-out", path.join(dir, "c")], { cwd: dir, stdio: "ignore" });
      return { certificate: execFileSync("cat", [path.join(dir, "c")], { cwd: dir, encoding: "utf8" }), key: execFileSync("cat", [path.join(dir, "k")], { cwd: dir, encoding: "utf8" }) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function world(served: { certificate: string; key: string } | null) {
    const secrets = new Map<string, Record<string, any>>();
    const patched: string[] = [];
    const kube = {
      async get(p: string) {
        return secrets.get(p) ?? null;
      },
      async apply(p: string, body: Record<string, any>) {
        secrets.set(p, body);
        return body;
      },
      async patch(p: string, body: Record<string, any>) {
        patched.push(p);
        return body;
      },
    } as unknown as Kube;
    const agent = new Agent(
      readConfig({ CELL_NAME: "acme", CELL_NAMESPACE: "afk-cell-acme", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.acme.test", CELL_CLIENT_ROLE: "r", CELL_WILDCARD_SECRET: "environments-wildcard", CELL_WILDCARD_RESTART: '["zot"]' }),
      kube,
    );
    agent.call = async (_o: string, route: string) => {
      expect(route).toBe("/api/cells/agent/wildcard");
      if (!served) throw new Error("/api/cells/agent/wildcard: 404 this hub issues no wildcard for this cell");
      return served;
    };
    return { agent, secrets, patched };
  }

  it("writes the hub's wildcard as a TLS Secret and restarts Zot, only when it changes", async () => {
    const w = world(selfSigned("*.acme.test"));
    await w.agent.syncWildcard();
    const s = w.secrets.get("/api/v1/namespaces/afk-cell-acme/secrets/environments-wildcard")!;
    expect(s.type).toBe("kubernetes.io/tls");
    expect(Buffer.from(s.data["tls.crt"], "base64").toString()).toContain("BEGIN CERTIFICATE");
    expect(w.patched).toEqual(["/apis/apps/v1/namespaces/afk-cell-acme/deployments/zot"]);
    await w.agent.syncWildcard();
    expect(w.patched).toHaveLength(1);
  });

  it("does nothing where the hub has none for it yet, or the chart names no Secret", async () => {
    const w = world(null);
    await w.agent.syncWildcard();
    expect(w.secrets.size).toBe(0);
    const off = world(selfSigned("x"));
    off.agent.cfg.wildcardSecret = "";
    await off.agent.syncWildcard();
    expect(off.secrets.size).toBe(0);
  });
});

describe("an environment in the cell (AFK-814)", () => {
  const envCfg = readConfig({
    CELL_NAME: "devsquad",
    CELL_NAMESPACE: "afk-cell-devsquad",
    HUB_MACHINES: "https://machines.example.test",
    HUB_JOIN: "https://join.example.test",
    CELL_ZOT_HOST: "zot.devsquad.example.test",
    CELL_CLIENT_ROLE: "afk-cell-devsquad-client",
    CELL_DENY_CIDRS: JSON.stringify(["10.244.0.0/16"]),
    CELL_ENV_DOMAIN: "cell.afk.example.com",
    CELL_ENV_GATEWAY: JSON.stringify({ name: "environments", namespace: "afk-cell-devsquad" }),
    CELL_ENV_INGRESS_PODS: JSON.stringify({ namespace: "envoy-gateway-system", labels: { "gateway.envoyproxy.io/owning-gateway-name": "environments" } }),
  });
  const client = { id: "c1", slug: "personal", name: "Personal" };
  const m = environmentManifests(envCfg, client, "fixture", "integration", { fenced: false });
  const of = (kind: string, name?: string) => m.find((x) => x.body.kind === kind && (!name || x.body.metadata.name === name))!;

  it("is a namespace of its own, labelled for the cell, the client, its product and its host, at the baseline pod security", () => {
    expect(of("Namespace").body.metadata).toMatchObject({
      name: "devsquad-fixture-integration",
      labels: {
        "afk.dev-squad.com/cell": "devsquad",
        "afk.dev-squad.com/client": "c1",
        "afk.dev-squad.com/purpose": "environment",
        "afk.dev-squad.com/host": "integration-fixture",
        "pod-security.kubernetes.io/enforce": "baseline",
      },
    });
    for (const x of m.filter((x) => x.body.kind !== "Namespace")) expect(x.body.metadata.namespace).toBe("devsquad-fixture-integration");
  });

  it("binds the cell's client role to the agent, and the deployer role to the environment's own deployer", () => {
    expect(of("RoleBinding", "afk-cell-agent").body.roleRef.name).toBe("afk-cell-devsquad-client");
    const deployer = of("RoleBinding", "afk-deployer").body;
    expect(deployer.roleRef).toMatchObject({ kind: "ClusterRole", name: "afk-cell-devsquad-deployer" });
    expect(deployer.subjects).toEqual([{ kind: "ServiceAccount", name: "afk-deployer", namespace: "devsquad-fixture-integration" }]);
    expect(of("SecretStore").body.spec.provider.vault.auth.jwt).toMatchObject({ role: "eso" });
  });

  it("lets the cell's Gateway in, and nothing else from outside the cell", () => {
    const np = of("NetworkPolicy").body.spec;
    expect(np.ingress).toEqual([
      { from: [{ namespaceSelector: { matchLabels: { "afk.dev-squad.com/cell": "devsquad" } } }] },
      {
        from: [
          {
            namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "envoy-gateway-system" } },
            podSelector: { matchLabels: { "gateway.envoyproxy.io/owning-gateway-name": "environments" } },
          },
        ],
      },
      FROM_CNPG_OPERATOR,
    ]);
    // A client's own workloads namespace still lets in only its cell, and the CNPG operator.
    expect(clientManifests(envCfg, client, "workloads").find((x) => x.body.kind === "NetworkPolicy")!.body.spec.ingress).toHaveLength(2);
  });

  it("gives a virtual cluster no ClusterRole of its own, the cell's Gateway under its own name, and a binding the fence admits", () => {
    const v = vclusterValues(envCfg);
    expect(v.rbac.clusterRole.enabled).toBe(false);
    expect(v.sync.toHost.gatewayApi.httpRoutes.enabled).toBe(true);
    expect(v.sync.fromHost.gateways.mappings.byName).toEqual({ "afk-cell-devsquad/environments": "afk-cell-devsquad/environments" });
    const b = vclusterBinding(envCfg, "devsquad-fixture-virtual-integration");
    expect(b.body.metadata.name).toBe("afk-cell-devsquad-vc-devsquad-fixture-virtual-integration");
    expect(b.body.roleRef.name).toBe("afk-cell-devsquad-vcluster");
    expect(b.body.subjects).toEqual([{ kind: "ServiceAccount", name: "vc-vcluster", namespace: "devsquad-fixture-virtual-integration" }]);
  });

  it("pins a virtual cluster's distro, CoreDNS and hosts-rewrite images for the chart version they were picked against, and leaves another's defaults (AFK-1479)", () => {
    const v = vclusterValues(envCfg);
    expect(v.controlPlane.distro.k8s.image.tag).toMatch(/^v1\.36\.\d+@sha256:[0-9a-f]{64}$/);
    // The distro, CoreDNS and the syncer, through the cell's Zot at their pins (AFK-2499).
    const distro = v.controlPlane.distro.k8s.image;
    expect(`${distro.registry}/${distro.repository}:${distro.tag}`).toBe(
      `${envCfg.zotHost}/mirror/ghcr.io/loft-sh/kubernetes:v1.36.8@sha256:d225f4838c54f1ae021599a76b332e9ca3f15d39faf5653b0f2d4829dfbe60ce`,
    );
    expect(v.controlPlane.coredns.deployment.image).toBe(
      `${envCfg.zotHost}/mirror/registry.k8s.io/coredns/coredns:v1.15.0@sha256:0a9d8c8ddf34347eb59aad9a8784f0710de88d6d112726d11d271f9bc6daca26`,
    );
    expect(v.controlPlane.statefulSet.image).toEqual({ registry: envCfg.zotHost, repository: "mirror/ghcr.io/loft-sh/vcluster-pro" });
    // The hosts rewrite's Alpine, off the chart's unpinned, end-of-life 3.20 (AFK-1691), through the cell's Zot (AFK-2403).
    const alpine = v.sync.toHost.pods.rewriteHosts.initContainer.image;
    expect(alpine).toMatchObject({ registry: envCfg.zotHost, repository: "mirror/docker.io/library/alpine" });
    expect(`${alpine.registry}/${alpine.repository}:${alpine.tag}`).toBe(
      `${envCfg.zotHost}/mirror/docker.io/library/alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf`,
    );
    expect(alpine.tag).toMatch(/^3\.(2[1-9]|[3-9]\d)\.\d+@sha256:[0-9a-f]{64}$/);
    const other = vclusterValues({ ...envCfg, environments: { ...envCfg.environments!, vcluster: { ...envCfg.environments!.vcluster, version: "0.0.1" } } });
    expect(other.controlPlane.distro).toBeUndefined();
    expect(other.controlPlane.coredns).toBeUndefined();
    expect(other.controlPlane.statefulSet.image).toBeUndefined();
    expect(other.sync.toHost.pods).toEqual({ useSecretsForSATokens: true });
  });

  it("keeps every virtual pod's token in a host Secret, never an annotation a reader of pods reads (AFK-4156)", () => {
    for (const version of ["0.37.8", "0.0.1"]) {
      const v = vclusterValues({ ...envCfg, environments: { ...envCfg.environments!, vcluster: { ...envCfg.environments!.vcluster, version } } }, "ns", { ownPolicies: true, egress: true });
      expect(v.sync.toHost.pods.useSecretsForSATokens).toBe(true);
    }
  });

  it("says why a failed install's pods failed, each message once, so a Do reads past helm's \"Job Failed\" (AFK-5995)", () => {
    const failed = (name: string, message: string) => ({
      metadata: { name },
      status: {
        phase: "Failed",
        initContainerStatuses: [{ name: "copy", state: { terminated: { exitCode: 1, message } } }],
        containerStatuses: [{ name: "install", state: { terminated: { exitCode: 0, reason: "Completed" } } }],
      },
    });
    const why = "the hub image carries no agent-sandbox v9 manifest at /app/agent-sandbox/v9/sandbox-with-extensions.yaml";
    const running = { metadata: { name: "afk-hub-0" }, status: { phase: "Running", containerStatuses: [{ name: "hub", state: { running: {} } }] } };
    expect(failedPodLines([failed("install-a", why), failed("install-b", why), failed("install-c", `${why}\n`), running])).toEqual([
      `pod install-a (and 2 more alike), container copy: ${why}`,
    ]);
    // A container restarted after an error says it from its last state; one with no message, by its reason or exit.
    const crashed = { metadata: { name: "afk-pg-0" }, status: { containerStatuses: [{ name: "pg", state: { running: {} }, lastState: { terminated: { exitCode: 137, reason: "OOMKilled" } } }] } };
    expect(failedPodLines([crashed])).toEqual(["pod afk-pg-0, container pg: OOMKilled"]);
    expect(failedPodLines([running])).toEqual([]);
  });

  it("reads a failed install's pods best-effort: stdout alone, and nothing where the read fails, so helm's own error stands (AFK-5995)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "failed-pods-"));
    const pods = JSON.stringify({ items: [{ metadata: { name: "install-a" }, status: { phase: "Failed", initContainerStatuses: [{ name: "copy", state: { terminated: { exitCode: 1, message: "no manifest" } } }] } }] });
    const kubectl = (name: string, body: string) => {
      const f = path.join(dir, name);
      writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return f;
    };
    try {
      // A discovery warning on stderr beside the JSON, as a virtual cluster's kubectl can print.
      const warns = kubectl("warns", `echo '${pods}'; echo 'E1109 could not get resource list for metrics.k8s.io/v1beta1: the server is currently unable to handle the request' >&2`);
      expect(await failedPodsSaid(warns, "ns")).toEqual(["pod install-a, container copy: no manifest"]);
      expect(await failedPodsSaid(kubectl("fails", "echo 'Unable to connect to the server' >&2; exit 1"), "ns")).toEqual([]);
      expect(await failedPodsSaid(kubectl("garbage", "echo 'not json'"), "ns")).toEqual([]);
      expect(await failedPodsSaid(kubectl("no-items", "echo '{}'"), "ns")).toEqual([]);
      expect(await failedPodsSaid(path.join(dir, "missing"), "ns")).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deletes once the virtual pods an older syncer left their tokens on, and fails where the running one still does (AFK-4156)", () => {
    const syncer = { metadata: { name: "vcluster-0", creationTimestamp: "2026-11-04T06:00:00Z" }, status: { startTime: "2026-11-04T06:00:05Z" } };
    const host = (name: string, at: string, token = true) => ({
      metadata: {
        name: `${name}-x-afk-x-vcluster`,
        creationTimestamp: at,
        annotations: { "vcluster.loft.sh/object-name": name, "vcluster.loft.sh/object-namespace": "afk", ...(token ? { "vcluster.loft.sh/token-abcd": "not-a-token" } : {}) },
      },
    });
    expect(tokensHeld([syncer, host("afk-hub-1", "2026-11-01T00:00:00Z"), host("afk-pg-0", "2026-11-04T06:10:00Z", false)])).toEqual([
      { namespace: "afk", name: "afk-hub-1", host: "afk-hub-1-x-afk-x-vcluster" },
    ]);
    expect(tokensHeld([syncer, host("afk-pg-0", "2026-11-04T06:10:00Z", false)])).toEqual([]);
    expect(() => tokensHeld([syncer, host("afk-hub-2", "2026-11-04T06:10:00Z")])).toThrow(/still puts tokens in annotations: afk-hub-2-x-afk-x-vcluster/);
    expect(() => tokensHeld([host("afk-hub-1", "2026-11-01T00:00:00Z")])).toThrow(/syncer isn't running/);
    const owned = { metadata: { ownerReferences: [{ uid: "rs", controller: true }] }, status: { phase: "Running" } };
    expect(tokenSweepAction(owned)).toBe("replace");
    expect(tokenSweepAction({ metadata: {}, status: { phase: "Running" } })).toBe("leave");
    expect(tokenSweepAction({ metadata: {}, status: { phase: "Succeeded" } })).toBe("delete");
    expect(tokenSweepAction(null)).toBe("gone");
    // An old ReplicaSet's pod, terminating after the upgrade scaled it to 0: nothing to delete, nothing to wait for.
    const leaving = { metadata: { ...owned.metadata, deletionTimestamp: "2026-11-04T06:20:00Z" }, status: { phase: "Running" } };
    expect(tokenSweepAction(leaving)).toBe("gone");
    expect(podsByController([leaving]).get("rs")).toBeUndefined();
    const ready = { type: "Ready", status: "True" };
    expect(
      podsByController([
        { ...owned, status: { phase: "Running", conditions: [ready] } },
        owned,
        { metadata: { ...owned.metadata, deletionTimestamp: "x" }, status: { phase: "Running", conditions: [ready] } },
        { metadata: { ownerReferences: [{ uid: "job", controller: true }] }, status: { phase: "Succeeded" } },
      ]),
    ).toEqual(new Map([["rs", { live: 2, ready: 1 }]]));
  });

  it("lets a virtual cluster see its namespace's environment-secrets, at the same name inside, and nothing else of the host's Secrets (AFK-1210)", () => {
    const ns = "devsquad-afk-integration";
    expect(vclusterValues(envCfg, ns).sync.fromHost.secrets).toEqual({ enabled: true, mappings: { byName: { [`${ns}/environment-secrets`]: `${ns}/environment-secrets` } } });
    expect(vclusterValues(envCfg).sync.fromHost.secrets).toBeUndefined();
  });

  it("leaves the pods an environment fences out of the cell's policy, and isolates them, only where the fence admits its own policies (AFK-1570)", () => {
    const own = environmentManifests(envCfg, client, "fixture", "integration", { fenced: false, ownPolicies: true }).filter((x) => x.body.kind === "NetworkPolicy");
    expect(own.map((x) => x.body.metadata.name)).toEqual(["afk-cell", "afk-cell-fenced"]);
    expect(own[0].body.spec.podSelector).toEqual({ matchExpressions: [{ key: "afk.dev-squad.com/fence", operator: "DoesNotExist" }] });
    // Whatever the label says: no pod the cell's policy leaves out is left with no policy.
    expect(own[1].body.spec).toEqual({ podSelector: { matchExpressions: [{ key: "afk.dev-squad.com/fence", operator: "Exists" }] }, policyTypes: ["Ingress", "Egress"] });
    expect(own[0].body.spec.egress).toEqual(of("NetworkPolicy").body.spec.egress);
    // Before such a fence, every pod is the cell's, as it was.
    expect(m.filter((x) => x.body.kind === "NetworkPolicy").map((x) => x.body.spec.podSelector)).toEqual([{}]);
    expect(clientManifests(envCfg, client, "workloads").find((x) => x.body.kind === "NetworkPolicy")!.body.spec.podSelector).toEqual({});
  });

  it("syncs a virtual cluster's NetworkPolicies only where its deployer may write them (AFK-1570)", () => {
    expect(vclusterValues(envCfg, "ns", { ownPolicies: true }).sync.toHost.networkPolicies).toEqual({ enabled: true });
    expect(vclusterValues(envCfg, "ns").sync.toHost.networkPolicies).toBeUndefined();
    const before = { rules: [{ apiGroups: ["networking.k8s.io"], resources: ["ingresses"], verbs: ["*"] }] };
    const after = { rules: [{ apiGroups: ["networking.k8s.io"], resources: ["ingresses", "networkpolicies"], verbs: ["*"] }] };
    expect([ownPoliciesOf(null), ownPoliciesOf(before), ownPoliciesOf(after)]).toEqual([false, false, true]);
    expect(ownPoliciesOf({ rules: [{ apiGroups: ["networking.k8s.io"], resources: ["networkpolicies"], verbs: ["get", "list"] }] })).toBe(false);
  });

  it("takes only an environment's and a product's names from the hub", () => {
    expect(environmentName("integration")).toBe("integration");
    expect(environmentName("do-afk-814")).toBe("do-afk-814");
    expect(() => environmentName("kube-system")).toThrow();
    expect(() => productSlug("../x")).toThrow();
  });

  it("serves no environment where its chart names no domain", () => {
    expect(() => environmentManifests(cfg, client, "fixture", "integration", { fenced: false })).toThrow(/no environments domain/);
  });
});

describe("an agent being replaced (AFK-4382)", () => {
  it("takes no task from its upgrade or stop until its pod is replaced, and polls again if it never is", () => {
    const at = 1_000_000;
    expect(holdsOff(null, at)).toBe(false);
    expect(holdsOff(at, at)).toBe(true);
    expect(holdsOff(at, at + REPLACED_WAIT_MS - 1)).toBe(true);
    expect(holdsOff(at, at + REPLACED_WAIT_MS)).toBe(false);
  });
});

describe("the tasks it holds (AFK-1273)", () => {
  it("says at each hello the tasks it runs now, and stops saying one once it has answered it", async () => {
    const agent = new Agent(
      readConfig({ CELL_NAME: "acme", CELL_NAMESPACE: "afk-cell-acme", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.acme.test", CELL_CLIENT_ROLE: "r" }),
      {} as Kube,
    );
    const calls: [string, any][] = [];
    agent.call = async (_o: string, route: string, body: any) => {
      calls.push([route, body]);
      return {};
    };
    agent.nodeArchitectures = async () => ["arm64"];
    let finish!: () => void;
    agent.copy = () => new Promise((resolve) => (finish = () => resolve({ digest: "sha256:x", output: "" })));
    const running = agent.task({ type: "task", taskId: "cell/t1", action: "copy", args: {} as CopyArgs });
    await agent.hello();
    expect(calls.at(-1)).toEqual(["/api/cells/agent/hello", expect.objectContaining({ tasks: ["cell/t1"] })]);
    finish();
    await running;
    expect(calls.at(-1)).toEqual(["/api/cells/agent/report", expect.objectContaining({ taskId: "cell/t1", ok: true })]);
    await agent.hello();
    expect(calls.at(-1)?.[1].tasks).toEqual([]);
  });

  it("hands a check its task, and says a running check's output so far as its answer will read it (AFK-2288)", async () => {
    const reads: string[] = [];
    const kube = {
      text: async (p: string) => {
        reads.push(p);
        return p.includes("container=setup") ? "installed" : "first\nsecond";
      },
    } as unknown as Kube;
    const agent = new Agent(
      readConfig({ CELL_NAME: "acme", CELL_NAMESPACE: "afk-cell-acme", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.acme.test", CELL_CLIENT_ROLE: "r" }),
      kube,
    );
    const calls: [string, any][] = [];
    agent.call = async (_o: string, route: string, body: any) => {
      calls.push([route, body]);
      return {};
    };
    let given: string | undefined;
    agent.check = async (_a: CheckArgs, taskId?: string) => {
      given = taskId;
      return { setup: null, check: null, error: null };
    };
    await agent.task({ type: "task", taskId: "cell/c1", action: "check", args: {} as CheckArgs });
    expect(given).toBe("cell/c1");

    const path = "/api/v1/namespaces/checks/pods/p1";
    const args = { setup: "set -e\necho setup" } as CheckArgs;
    // Setup still running: only its own output, and no read of a check that hasn't started.
    const inSetup = { status: { initContainerStatuses: [{ name: "setup", state: { running: {} } }], containerStatuses: [{ name: "check", state: { waiting: {} } }] } };
    await agent.tellCheckOutput(["cell/c2"], path, args, inSetup);
    expect(calls.at(-1)).toEqual(["/api/cells/agent/progress", { taskId: "cell/c2", output: "[afk] setup:\ninstalled" }]);
    expect(reads.some((r) => r.includes("container=check"))).toBe(false);
    // The check running after it: both, as the answer joins them.
    const inCheck = { status: { initContainerStatuses: [{ name: "setup", state: { terminated: { exitCode: 0 } } }], containerStatuses: [{ name: "check", state: { running: {} } }] } };
    await agent.tellCheckOutput(["cell/c2"], path, args, inCheck);
    expect(calls.at(-1)).toEqual(["/api/cells/agent/progress", { taskId: "cell/c2", output: "[afk] setup:\ninstalled\n[afk] check:\nfirst\nsecond" }]);
    // Nothing started yet: nothing said.
    const before = calls.length;
    await agent.tellCheckOutput(["cell/c2"], path, { setup: null } as unknown as CheckArgs, { status: { containerStatuses: [{ name: "check", state: { waiting: {} } }] } });
    expect(calls.length).toBe(before);
    // A hub without the route refuses it, which is no matter.
    agent.call = async () => {
      throw new Error("404");
    };
    await expect(agent.tellCheckOutput(["cell/c2"], path, args, inCheck)).resolves.toBeUndefined();
  });

  it("removes a check's pod the hub stops, only one it is checking in the client's checks namespace (AFK-2483)", async () => {
    const removed: string[] = [];
    const kube = { remove: async (p: string) => void removed.push(p) } as unknown as Kube;
    const agent = new Agent(
      readConfig({ CELL_NAME: "acme", CELL_NAMESPACE: "afk-cell-acme", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.acme.test", CELL_CLIENT_ROLE: "r" }),
      kube,
    );
    const client = { id: "c1", slug: "personal", name: "Personal" };
    agent.served.set("c1", client);
    const ns = checkPod(agent.cfg, client, { ...({} as CheckArgs), name: "afk-check-0a1b2c3d", tree: "t".repeat(32), repos: [], services: [], env: {}, image: "alpine:3", setupImage: "alpine:3", run: "true", setup: null, memoryBytes: 1, cpuMillis: null, setupMemoryBytes: 1, setupCpuMillis: null, timeoutMs: 1000, clientId: "c1" }).metadata.namespace;
    agent.checking.add(`${ns}/afk-check-0a1b2c3d`);
    expect(await agent.checkStop({ clientId: "c1", name: "afk-check-0a1b2c3d" })).toEqual({ removed: true });
    expect(removed).toEqual([`/api/v1/namespaces/${ns}/pods/afk-check-0a1b2c3d`]);
    // A pod it isn't checking, by any name, is left alone.
    expect(await agent.checkStop({ clientId: "c1", name: "kube-proxy" })).toEqual({ removed: false });
    expect(removed).toHaveLength(1);
    await expect(agent.checkStop({ clientId: "c9", name: "afk-check-0a1b2c3d" })).rejects.toThrow("this cell does not serve that client");
  });

  it("starts a poll's tasks even when reconciling its clients throws, so the next poll holds them (AFK-1794)", async () => {
    const failing = { get: async () => null, list: async () => [], apply: async () => { throw new Error("the API server refused the apply"); } } as unknown as Kube;
    const agent = new Agent(
      readConfig({ CELL_NAME: "acme", CELL_NAMESPACE: "afk-cell-acme", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.acme.test", CELL_CLIENT_ROLE: "r" }),
      failing,
    );
    agent.call = async () => ({ jwt: "jwt" });
    let started = false;
    agent.copy = () => ((started = true), new Promise(() => {}));
    const orders = { clients: [{ id: "c1", slug: "personal", name: "Personal" }], commands: [{ type: "task" as const, taskId: "cell/t2", action: "copy" as const, args: {} as CopyArgs }] };
    await expect(agent.apply(orders)).rejects.toThrow("the API server refused the apply");
    expect(started).toBe(true);
    expect([...agent.held]).toEqual(["cell/t2"]);
  });
});

describe("the images its cluster runs (AFK-1453)", () => {
  it("names each namespace's cell and its distinct images, init containers' included, and nothing else of a pod", () => {
    const ns = (name: string, cell?: string) => ({ metadata: { name, labels: cell ? { "afk.dev-squad.com/cell": cell } : {} } });
    const pod = (namespace: string, images: string[], init: string[] = []) => ({
      metadata: { namespace },
      spec: { initContainers: init.map((image) => ({ image })), containers: images.map((image) => ({ image, env: [{ name: "TOKEN", value: "secret" }] })) },
    });
    const out = runningImages(
      [ns("afk"), ns("devsquad-acme-checks", "devsquad"), ns("empty", "devsquad")],
      [pod("devsquad-acme-checks", ["node:24", "b:1"], ["a:1"]), pod("devsquad-acme-checks", ["node:24"]), pod("afk", ["zot.hub.test/afk/hub:1"])],
    );
    expect(out).toEqual({
      namespaces: { afk: null, "devsquad-acme-checks": "devsquad", empty: "devsquad" },
      images: { afk: ["zot.hub.test/afk/hub:1"], "devsquad-acme-checks": ["a:1", "b:1", "node:24"] },
    });
    expect(JSON.stringify(out)).not.toContain("secret");
  });

  it("answers the images task with its cell, listing pods only in its own namespace and those it made for its cell's clients (AFK-1530, AFK-1453)", async () => {
    const listed: string[] = [];
    const kube = {
      list: async (p: string) => {
        listed.push(p);
        if (p.startsWith("/api/v1/namespaces?")) return [{ metadata: { name: "acme-x", labels: { "afk.dev-squad.com/cell": "acme" } } }];
        return [{ metadata: { namespace: p.split("/")[4] }, spec: { containers: [{ image: "a:1" }] } }];
      },
    } as unknown as Kube;
    const agent = new Agent(
      readConfig({ CELL_NAME: "acme", CELL_NAMESPACE: "afk-cell-acme", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.acme.test", CELL_CLIENT_ROLE: "r" }),
      kube,
    );
    const reports: any[] = [];
    agent.call = async (_o: string, _route: string, body: any) => (reports.push(body), {});
    await agent.task({ type: "task", taskId: "cell/t1", action: "images", args: {} });
    expect(listed).toEqual([
      `/api/v1/namespaces?labelSelector=${encodeURIComponent("afk.dev-squad.com/cell=acme,afk.dev-squad.com/client")}`,
      "/api/v1/namespaces/afk-cell-acme/pods",
      "/api/v1/namespaces/acme-x/pods",
    ]);
    expect(listed).not.toContain("/api/v1/pods");
    expect(reports[0]).toEqual({
      taskId: "cell/t1",
      ok: true,
      result: { cell: "acme", namespaces: { "afk-cell-acme": "acme", "acme-x": "acme" }, images: { "acme-x": ["a:1"], "afk-cell-acme": ["a:1"] } },
    });
  });
});

describe("Zot's disk (AFK-1813)", () => {
  const AT = "2026-10-22T10:00:00.000Z";
  it("reads busybox df -Pk's line for the volume", () => {
    const out = "Filesystem           1024-blocks    Used Available Capacity Mounted on\n/dev/sdc              30787492  28636600   2134508  93% /var/lib/registry";
    expect(parseDf(out, AT)).toEqual({ usedBytes: 28636600 * 1024, sizeBytes: 30787492 * 1024, at: AT });
    expect(parseDf("error: container disk not found", AT)).toBeNull();
    expect(parseDf("", AT)).toBeNull();
  });

  it("logs from 80%, and says nothing below", () => {
    const GiB = 2 ** 30;
    expect(registryDiskLine({ usedBytes: 27 * GiB, sizeBytes: 30 * GiB, at: AT })).toBe("disk 90% full (27.0 GB of 30.0 GB): a build's push may not fit");
    expect(registryDiskLine({ usedBytes: 20 * GiB, sizeBytes: 30 * GiB, at: AT })).toBeNull();
  });
});

describe("the probe task (AFK-1753)", () => {
  it("GETs each URL its hub asks once, never following a redirect, and drops what isn't an http URL", async () => {
    const { createServer } = await import("node:http");
    const server = createServer((req, res) => {
      if (req.url === "/moved") {
        res.writeHead(302, { location: "/elsewhere" });
        return res.end();
      }
      if (req.url === "/slow") return setTimeout(() => res.end("late"), 200);
      res.end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const agent = new Agent(readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://hub.example.test", HUB_JOIN: "https://join.example.test", CELL_ZOT_HOST: "zot.fixture.example.test", CELL_CLIENT_ROLE: "r" }), {} as Kube);
      const { outcomes } = await agent.handlers.probe({ urls: [`${base}/`, `${base}/moved`, `${base}/slow`, "file:///etc/passwd"], timeoutMs: 5_000 });
      expect(outcomes.map((o) => [o.url.slice(base.length), o.status])).toEqual([
        ["/", "200"],
        ["/moved", "302"],
        ["/slow", "200"],
      ]);
      expect(outcomes[2].ms).toBeGreaterThanOrEqual(190);
      expect(await probeOnce(`${base}/slow`, 50)).toMatchObject({ status: "timeout", ms: 50 });
      // The forms beyond a GET (AFK-4639), and a task in a form that writes, dropped unprobed.
      const forms = await agent.handlers.probe({
        urls: [],
        timeoutMs: 5_000,
        probes: [
          { key: `HEAD ${base}/ 200`, spec: { kind: "http", method: "HEAD", url: `${base}/`, expect: "200" } },
          { key: "tcp", spec: { kind: "tcp", host: "127.0.0.1", port: (server.address() as AddressInfo).port } },
          { key: "post", spec: { kind: "http", method: "POST" as "GET", url: `${base}/`, expect: "200" } },
        ],
      });
      expect(forms.outcomes.map((o) => [o.url.replace(base, ""), o.status])).toEqual([
        ["HEAD / 200", "200"],
        ["tcp", "open"],
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
});
