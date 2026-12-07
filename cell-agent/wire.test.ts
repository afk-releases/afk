import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { mintTicket, POD } from "../src/lib/cells/pod-boot.ts";
import { CHART_YAML, shippedFilesOf } from "../src/lib/cells/chart-version.ts";
import { isEnvironmentName, isProductSlug } from "../src/lib/cells/names.ts";
import { CELL_JOIN, CELL_RENEWAL, OPENBAO_ASK } from "../src/lib/cells/requests.ts";
import { sessionReport } from "../src/lib/cells/session-report.ts";
import { readFields } from "../src/lib/wire-read.ts";
import { BOOT_TICKET, certificateRequest, newKey, readConfig, runnerForwardable, SESSION_PATH, sessionSandbox, type SandboxArgs } from "./agent.mts";
import { environmentName, productSlug } from "./templates.mts";
import { CLIENT, pooledAgent, QUOTA_REFUSAL, REFUSED_SESSION } from "./pooled-cell.fixture.ts";

/**
 * What the hub, the cell agent and a pod's runner must agree on that no type
 * can pin (AFK-1096): which runner routes a pod's forwarder passes, where a
 * session's things are in its pod, and the names of the variables its runner
 * reads. The types are shared with `import type`; these are values.
 */

const ROOT = path.resolve(import.meta.dirname, "..");
/** The files the chart ships of the agent, as Chart.yaml names them (AFK-2563). */
const SHIPPED = shippedFilesOf(readFileSync(path.join(ROOT, CHART_YAML), "utf8"));
const ID = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";

/** Every route under `api/runner/[id]/`, as a pod would ask it: `hello`, `mcp/harness`. */
function runnerRoutes(): string[] {
  const base = path.join(ROOT, "src/app/api/runner/[id]");
  const out: string[] = [];
  const walk = (dir: string, rel: string[]) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full, [...rel, name.startsWith("[") ? "harness" : name]);
      else if (name === "route.ts") out.push(rel.join("/"));
    }
  };
  walk(base, []);
  return out.sort();
}

/**
 * Runner routes a pod's forwarder does not pass. None today: `grant` (AFK-999)
 * and `account-token` (AFK-1073) joined `SESSION_PATH` in AFK-1613.
 */
const NOT_FORWARDED: string[] = [];

describe("a pod's runner routes", () => {
  it("are the routes the hub serves, each passed but those named as not", () => {
    const routes = runnerRoutes();
    expect(routes.length).toBeGreaterThan(5);
    for (const r of routes) {
      const method = r === "transcript" ? "GET" : "POST";
      expect([r, runnerForwardable(method, `/api/runner/${ID}/${r}`)]).toEqual([r, !NOT_FORWARDED.includes(r)]);
    }
  });

  it("name no route the hub doesn't serve", () => {
    const named = /\(([^()]+)\)\$$/.exec(SESSION_PATH.source)![1].split("|").map((r) => r.replace(/\\\//g, "/").replace(/\/\[.*$/, "/harness"));
    expect(named.sort()).toEqual(runnerRoutes().filter((r) => !NOT_FORWARDED.includes(r)));
  });
});

describe("a session's pod", () => {
  const cfg = readConfig({
    CELL_NAME: "fixture",
    CELL_NAMESPACE: "afk-cell-fixture",
    HUB_MACHINES: "https://machines.example.test",
    HUB_JOIN: "https://join.example.test",
    CELL_ZOT_HOST: "zot.fixture.example.test",
    CELL_CLIENT_ROLE: "afk-cell-fixture-client",
    CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "fixture" }),
    CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/cell", value: "fixture" }),
    CELL_SESSIONS: JSON.stringify({ memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
    CELL_GATEWAY: "1",
  });
  const args: SandboxArgs = {
    clientId: "c1",
    session: ID,
    name: "s-0b9183c8",
    job: "do",
    product: "afk",
    runnerImage: "afk/runner:689cdc740d75",
    toolchain: { image: "afk/default:689cdc740d75", uid: 1000, gid: 1000, path: "/usr/local/bin:/usr/bin:/bin" },
    resources: { requests: { cpu: "250m", memory: "4608Mi" }, limits: { cpu: "2000m", memory: "4608Mi" } },
    memoryBytes: 4608 * 1024 ** 2,
    ticket: mintTicket(),
    mise: true,
  };
  const pod = sessionSandbox(cfg, { id: "c1", slug: "personal", name: "Personal" }, args, "-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----", "10.0.0.53").spec.podTemplate.spec;
  const runner = pod.containers.find((c: { name: string }) => c.name === "runner") ?? pod.containers[0];
  const mounts: string[] = runner.volumeMounts.map((m: { mountPath: string }) => m.mountPath);
  const env = new Map<string, string>(runner.env.map((e: { name: string; value: string }) => [e.name, e.value]));

  it("takes the ticket the hub mints", () => {
    expect(BOOT_TICKET.test(mintTicket())).toBe(true);
  });

  it("mounts what the hub's boot names where it names it", () => {
    expect(mounts).toContain(POD.runner);
    expect(mounts).toContain(POD.secrets);
    expect(mounts).toContain(POD.mise);
    const disk = runner.volumeMounts.find((m: { name: string }) => m.name === "disk").mountPath;
    expect(POD.workspace.startsWith(`${disk}/`)).toBe(true);
    expect(POD.home.startsWith(`${disk}/`)).toBe(true);
    expect(env.get("HOME")).toBe(POD.home);
    expect(runner.command.join(" ")).toContain(`${POD.runner}/app/runner/runner.mts`);
  });

  it("sets every variable the runner reads from its pod", () => {
    const read = new Set([...readFileSync(path.join(ROOT, "runner/runner.mts"), "utf8").matchAll(/process\.env\.(AFK_[A-Z_]+)/g)].map((m) => m[1]));
    // A warm pod's ticket comes in a file, not the variable.
    const either = ["AFK_BOOT_TICKET", "AFK_BOOT_TICKET_FILE"];
    // A test's own build of the runner's seal (AFK-9773, runner-census.test.ts); a pod's runner loads its image's.
    const testsOnly = ["AFK_RUNNER_SEALED_NODE"];
    for (const name of read) {
      if (either.includes(name) || testsOnly.includes(name)) continue;
      expect([name, env.has(name)]).toEqual([name, true]);
    }
    expect(either.some((n) => env.has(n))).toBe(true);
  });
});

describe("the cell agent's shipped files", () => {
  it("load on their own, with the hub's types erased", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-cell-agent-"));
    try {
      const shipped = SHIPPED;
      expect(shipped.length).toBeGreaterThan(0);
      for (const f of shipped) copyFileSync(path.join(ROOT, f), path.join(dir, path.basename(f)));
      // Its main guard keeps it from starting: only the import is tried.
      const said = execFileSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(path.join(dir, "agent.mts"))}); console.log(typeof m.Agent)`], {
        cwd: dir,
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", NODE_ENV: "production" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(said.trim()).toBe("function");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Every key path an object holds: `budget.pools.burst.nodes`, `sandboxes[].pool`. */
function keyPaths(v: unknown, at = ""): string[] {
  if (Array.isArray(v)) return [...new Set(v.flatMap((x) => keyPaths(x, `${at}[]`)))].sort();
  if (!v || typeof v !== "object") return at ? [at] : [];
  return Object.entries(v)
    .flatMap(([k, x]) => keyPaths(x, at ? `${at}.${k}` : k))
    .sort();
}

describe("a cell's session report, through the hub's reader (AFK-2014)", () => {
  it("keeps every key a fully configured agent sends, but the OOM kills' keys only the agent reads", async () => {
    const sent = (await pooledAgent().sessionReport())!;
    const read = sessionReport(JSON.parse(JSON.stringify(sent)));
    const own = (p: string) => p !== "oomKills[].key";
    expect(keyPaths(read)).toEqual(keyPaths(sent).filter(own));
    expect(read).toEqual({ ...sent, oomKills: sent.oomKills!.map(({ key: _, ...k }) => k) });
    // Fully configured: everything AFK-1292's admission by node reads is there,
    // and AFK-2627's queue: its depth and a Pending pod's wait for room.
    for (const p of ["budget.pools.burst.nodes[]", "budget.pools.steady.nodeBytes", "budget.overheadBytes", "budget.overheadMillis", "sandboxes[].pool", "sandboxes[].node", "sandboxes[].waiting", "sandboxes[].refused", "sandboxes[].refusedAt", "warm[].ready", "gateway.applied", "gateway.error", "gateway.served.digest", "gateway.served.pending[].host", "gateway.served.pending[].credential", "gateway.served.pending[].client", "gateway.served.pending[].account", "gateway.served.pending[].product", "gateway.served.pending[].job", "gateway.replicas[].pod", "gateway.replicas[].workingSetBytes", "gateway.replicas[].limitBytes", "gateway.replicas[].oomKilledAt", "fence[]", "sandbox", "evals", "oomKills[].container", "resized[].key", "resized[].outcome", "resized[].detail", "placement", "queueDepth", "pods[].clientId", "pods[].limit", "pods[].used"]) {
      expect(keyPaths(read)).toContain(p);
    }
    expect(read?.queueDepth).toBe(3);
    // Its sessions pod limit and what the quota counts (AFK-7831): the refused Sandbox makes no pod, so adds none.
    expect(read?.pods).toEqual([{ clientId: CLIENT.id, limit: 7, used: 3 }]);
    expect(read?.sandboxes.map((s) => s.waiting)).toContain("room");
    // A pod the quota refused (AFK-4374): the agent's own message and time, as the hub reads them.
    const refused = read?.sandboxes.find((s) => s.session === REFUSED_SESSION);
    expect(refused?.refused).toBe(QUOTA_REFUSAL);
    expect(refused?.refusedAt).toBe(Date.parse("2026-11-02T09:00:30Z"));
  });
});

describe("the cell agent's version", () => {
  it("hashes every file the chart ships of it, so a gateway-only release moves it", () => {
    const source = readFileSync(path.join(ROOT, "cell-agent/agent.mts"), "utf8");
    const hashed = /const VERSION = createHash\("sha256"\)([\s\S]*?)\.digest/.exec(source)![1];
    for (const f of SHIPPED) {
      if (f === "cell-agent/agent.mts") expect(hashed).toContain("import.meta.url)))");
      else expect(hashed).toContain(`"./${path.basename(f)}"`);
    }
  });
});

/** An agent whose calls to the hub are kept rather than sent, each answered with `answer`. */
function calling(answer: Record<string, unknown>) {
  const agent = pooledAgent();
  const sent: { route: string; body: unknown }[] = [];
  agent.call = async (_origin: string, route: string, body: unknown) => {
    sent.push({ route, body: JSON.parse(JSON.stringify(body)) });
    return answer;
  };
  return { agent, sent };
}

describe("the names a cell asks by, at both ends (AFK-2549)", () => {
  const slugs = ["afk", "personal", "a", "shop-2", "0x", "a".repeat(63), "a".repeat(64), "", "-shop", "Shop", "shop_2", "shop.2", "ün"];
  const environments = ["integration", "demo", "do-afk-2549", "do-x", `do-${"a".repeat(40)}`, `do-${"a".repeat(41)}`, "do-", "do-AFK-1", "prd", "Integration", "integration ", ""];

  it("decides a product's slug and an environment's name alike in the agent and the hub", () => {
    const agentSays = (f: (v: unknown) => string, v: string) => {
      try {
        return f(v) === v;
      } catch {
        return false;
      }
    };
    for (const v of slugs) expect([v, agentSays(productSlug, v)]).toEqual([v, isProductSlug(v)]);
    for (const v of environments) expect([v, agentSays(environmentName, v)]).toEqual([v, isEnvironmentName(v)]);
    expect(slugs.filter(isProductSlug).length).toBeGreaterThan(3);
    expect(environments.filter(isEnvironmentName).length).toBeGreaterThan(3);
  });
});

describe("a cell's OpenBao asks, join and renewal, through the hub's tables (AFK-2549)", () => {
  it("keeps every key of an environment's eso ask", async () => {
    const { agent, sent } = calling({ jwt: "x" });
    await agent.writeJwt(CLIENT, "afk-cell-fixture-personal-do-afk-1", { clientId: CLIENT.id, purpose: "eso", product: "personal", environment: "do-afk-1" });
    expect(sent.map((s) => s.route)).toEqual(["/api/cells/agent/openbao-jwt"]);
    expect(readFields(OPENBAO_ASK, sent[0].body)).toEqual(sent[0].body);
  });

  it("keeps every key of the gateway's ask, which names no environment", async () => {
    const { agent, sent } = calling({ jwt: "x" });
    await agent.gatewayStore(CLIENT);
    expect(sent[0]).toEqual({ route: "/api/cells/agent/openbao-jwt", body: { clientId: CLIENT.id, purpose: "gateway" } });
    expect(readFields(OPENBAO_ASK, sent[0].body)).toEqual(sent[0].body);
  });

  it("reads an ask from an agent before AFK-2529 as naming no environment, and one outside the grammar as a wrong one", () => {
    expect(readFields(OPENBAO_ASK, { clientId: "c1", purpose: "eso" })).toEqual({ clientId: "c1", purpose: "eso" });
    expect(readFields(OPENBAO_ASK, { clientId: "c1", purpose: "eso", product: "Shop", environment: "prd" })).toEqual({ clientId: "c1", purpose: "eso", product: null, environment: null });
    expect(readFields(OPENBAO_ASK, { clientId: "c1", purpose: "gateway-writer" })).toEqual({ clientId: "c1" });
  });

  it("keeps every key of a join, its display name included", async () => {
    const { agent, sent } = calling({ cellId: "cell1", token: "t", certificate: "c" });
    agent.loadIdentity = async () => null;
    agent.saveIdentity = async () => {};
    agent.kube = { ...agent.kube, get: async () => ({ data: { token: Buffer.from("afkjoin.cell1.secret").toString("base64") } }) };
    await agent.ensureIdentity();
    const join = sent.find((s) => s.route === "/api/cells/join")!;
    expect(Object.keys(join.body as object).sort()).toEqual(["csr", "name", "token"]);
    expect(readFields(CELL_JOIN, join.body)).toEqual(join.body);
    expect(readFields(CELL_JOIN, { ...(join.body as object), name: "Fixture cell · UK South" }).name).toBe("Fixture cell · UK South");
    expect(readFields(CELL_JOIN, { token: "t", csr: (join.body as { csr: string }).csr }).name).toBe("");
  });

  it("keeps the certificate request a renewal carries", () => {
    const body = JSON.parse(JSON.stringify({ csr: certificateRequest(newKey(), "afk-cell:cell1") }));
    expect(readFields(CELL_RENEWAL, body)).toEqual(body);
    expect(readFields(CELL_RENEWAL, { csr: "not a request" })).toEqual({});
  });
});
