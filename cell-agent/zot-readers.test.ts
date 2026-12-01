import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import type { CellClient } from "../src/lib/cells/types.ts";
import { parseChecks } from "../src/lib/checks.ts";
import { checkEnv, scanCheck } from "../src/lib/check-place/shared.ts";
import {
  Agent,
  checkPod,
  clientManifests,
  environmentManifests,
  readConfig,
  readerProducts,
  vclusterValues,
  zotReader,
  zotReadersManifests,
  type CheckArgs,
  type Kube,
} from "./agent.mts";

// Each client's own reader on the cell's Zot (AFK-6259): it reads that
// client's products alone, and every one of its namespaces pulls with it.

const cfg = readConfig({
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_ZOT_READERS: "1",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_DENY_CIDRS: JSON.stringify(["10.244.0.0/16"]),
});
const envCfg = readConfig({
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_ZOT_READERS: "1",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_ENV_DOMAIN: "cell.afk.example.com",
  CELL_ENV_GATEWAY: JSON.stringify({ name: "environments", namespace: "afk-cell-fixture" }),
  CELL_ENV_INGRESS_PODS: JSON.stringify({ namespace: "envoy-gateway-system", labels: { "gateway.envoyproxy.io/owning-gateway-name": "environments" } }),
});

const decoded = (b: Record<string, any>, key: string) => Buffer.from(b.data[key], "base64").toString("utf8");
const hash = (c: string) => `$2a$10$${c.repeat(53)}`;

function fake(held: Record<string, Record<string, any>> = {}) {
  const applied = new Map<string, Record<string, any>>(Object.entries(held));
  const writes: string[] = [];
  const patched: [string, any][] = [];
  const kube: Kube = {
    async get(p) {
      return applied.get(p) ?? null;
    },
    async apply(p, body) {
      applied.set(p, body);
      writes.push(p);
      return body;
    },
    async create(_p, body) {
      return body;
    },
    async patch(p, body) {
      patched.push([p, body]);
      return body;
    },
    async remove() {},
    async text() {
      return "";
    },
    async list(p) {
      if (!p.startsWith("/api/v1/namespaces?")) return [];
      const selector = decodeURIComponent(p.split("labelSelector=")[1] ?? "");
      const want = selector.split(",").map((kv) => kv.split("="));
      return [...applied.values()]
        .filter((b) => b.kind === "Namespace" && want.every(([k, v]) => (v === undefined ? k in b.metadata.labels : b.metadata.labels[k] === v)))
        .map((b) => ({ metadata: b.metadata, status: { phase: "Active" } }));
    },
  };
  return { kube, applied, writes, patched };
}

function agentOn(kube: Kube, c = cfg) {
  const agent = new Agent(c, kube);
  agent.call = async () => ({ jwt: "jwt" });
  let n = 0;
  agent.bcrypt = async () => hash(String.fromCharCode(97 + n++));
  return agent;
}

const shop: CellClient = { id: "c1", slug: "shop-co", name: "Shop Co", products: ["till", "shop"] };
const blog: CellClient = { id: "c2", slug: "blog-co", name: "Blog Co", products: ["blog"] };

describe("a client's reader on the cell's Zot (AFK-6259)", () => {
  it("is named for its client, and reads its products by slug, each a slug", () => {
    expect(zotReader({ slug: "Shop Co" })).toBe("client-shop-co");
    expect(readerProducts({ products: ["till", "shop", "till", "../x", "Shop"] })).toEqual(["shop", "till"]);
    expect(readerProducts({})).toEqual([]);
  });

  it("keeps its password in the agent's own Secret, and gives Zot's pod only its hash and products", () => {
    const [passwords, readers] = zotReadersManifests(cfg, [{ user: "client-shop-co", password: "pw", hash: hash("a"), products: ["shop"] }]);
    expect(passwords.path).toBe("/api/v1/namespaces/afk-cell-fixture/secrets/zot-reader-passwords");
    expect(JSON.parse(decoded(passwords.body, "passwords.json"))).toEqual({ "client-shop-co": { password: "pw", hash: hash("a") } });
    expect(readers.path).toBe("/api/v1/namespaces/afk-cell-fixture/secrets/zot-readers");
    expect(Object.keys(readers.body.data).sort()).toEqual(["htpasswd", "readers.json"]);
    expect(JSON.parse(decoded(readers.body, "readers.json"))).toEqual([{ user: "client-shop-co", products: ["shop"] }]);
    expect(decoded(readers.body, "htpasswd")).toBe(`client-shop-co:${hash("a")}\n`);
    expect(JSON.stringify(readers.body)).not.toContain(Buffer.from("pw").toString("base64"));
  });

  it("puts each client's own reader in a pull secret in each of its namespaces, which their default ServiceAccount names", async () => {
    const { kube, applied } = fake();
    await agentOn(kube).reconcile([shop, blog]);
    for (const ns of ["fixture-shop-co", "fixture-shop-co-delivery", "fixture-shop-co-checks"]) {
      const secret = applied.get(`/api/v1/namespaces/${ns}/secrets/zot-pull`)!;
      expect(secret.type).toBe("kubernetes.io/dockerconfigjson");
      const auth = JSON.parse(decoded(secret, ".dockerconfigjson")).auths["zot.fixture.example.test"].auth;
      expect(Buffer.from(auth, "base64").toString().split(":")[0]).toBe("client-shop-co");
      expect(applied.get(`/api/v1/namespaces/${ns}/serviceaccounts/default`)!.imagePullSecrets).toEqual([{ name: "zot-pull" }]);
    }
    const blogAuth = JSON.parse(decoded(applied.get("/api/v1/namespaces/fixture-blog-co-checks/secrets/zot-pull")!, ".dockerconfigjson")).auths["zot.fixture.example.test"].auth;
    expect(Buffer.from(blogAuth, "base64").toString().split(":")[0]).toBe("client-blog-co");
    const readers = JSON.parse(decoded(applied.get("/api/v1/namespaces/afk-cell-fixture/secrets/zot-readers")!, "readers.json"));
    expect(readers).toEqual([
      { user: "client-blog-co", products: ["blog"] },
      { user: "client-shop-co", products: ["shop", "till"] },
    ]);
  });

  it("makes a password once and keeps it, through later rounds and a new agent, and drops a client no longer served", async () => {
    const { kube, applied, writes } = fake();
    const first = agentOn(kube);
    await first.reconcile([shop, blog]);
    const before = JSON.parse(decoded(applied.get("/api/v1/namespaces/afk-cell-fixture/secrets/zot-reader-passwords")!, "passwords.json"));
    const written = writes.filter((p) => p.endsWith("/secrets/zot-readers")).length;
    await first.reconcile([shop, blog]);
    // Nothing changed, so nothing is written again.
    expect(writes.filter((p) => p.endsWith("/secrets/zot-readers")).length).toBe(written);
    const second = agentOn(kube);
    second.bcrypt = async () => {
      throw new Error("no new password should be made");
    };
    await second.reconcile([shop]);
    const after = JSON.parse(decoded(applied.get("/api/v1/namespaces/afk-cell-fixture/secrets/zot-reader-passwords")!, "passwords.json"));
    expect(after).toEqual({ "client-shop-co": before["client-shop-co"] });
    expect(decoded(applied.get("/api/v1/namespaces/afk-cell-fixture/secrets/zot-readers")!, "htpasswd")).toBe(`client-shop-co:${before["client-shop-co"].hash}\n`);
  });

  it("gives an environment's namespace its client's pull secret, and its virtual cluster's synced pods' ServiceAccount, at install and for those made before", async () => {
    const pull = { user: "client-shop-co", password: "pw" };
    const m = environmentManifests(envCfg, shop, "shop", "stg", { fenced: false, pull });
    expect(m.find((x) => x.path === "/api/v1/namespaces/fixture-shop-stg/secrets/zot-pull")).toBeDefined();
    expect(m.find((x) => x.path === "/api/v1/namespaces/fixture-shop-stg/serviceaccounts/default")!.body.imagePullSecrets).toEqual([{ name: "zot-pull" }]);
    expect(vclusterValues(envCfg, "fixture-shop-stg").controlPlane.advanced.workloadServiceAccount.imagePullSecrets).toEqual([{ name: "zot-pull" }]);
    const ns = { apiVersion: "v1", kind: "Namespace", metadata: { name: "fixture-shop-stg", labels: { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/client": "c1", "afk.dev-squad.com/purpose": "environment" } } };
    const { kube, applied, patched } = fake({
      "/api/v1/namespaces/fixture-shop-stg": ns,
      "/api/v1/namespaces/fixture-shop-stg/serviceaccounts/vc-workload-vcluster": { kind: "ServiceAccount" },
    });
    await agentOn(kube, envCfg).reconcile([shop]);
    expect(applied.get("/api/v1/namespaces/fixture-shop-stg/secrets/zot-pull")).toBeDefined();
    expect(patched).toContainEqual(["/api/v1/namespaces/fixture-shop-stg/serviceaccounts/vc-workload-vcluster", { imagePullSecrets: [{ name: "zot-pull" }] }]);
  });

  it("makes no reader and names no pull secret in a cell with no Zot of its own, whose pods pull as the namespace they are synced into does", async () => {
    const slim = readConfig({
      CELL_NAME: "fixture",
      CELL_NAMESPACE: "afk-cell-fixture",
      HUB_MACHINES: "https://machines.example.test",
      HUB_JOIN: "https://join.example.test",
      CELL_ZOT_HOST: "zot.fixture.example.test",
      CELL_CLIENT_ROLE: "afk-cell-fixture-client",
    });
    const { kube, applied } = fake();
    const agent = agentOn(kube, slim);
    agent.bcrypt = async () => {
      throw new Error("no reader is made here");
    };
    await agent.reconcile([shop]);
    expect([...applied.keys()].some((p) => p.includes("zot-pull") || p.includes("zot-reader"))).toBe(false);
    expect(checkPod(slim, shop, { clientId: "c1", name: "afk-check-0a1b2c3d", image: "alpine:3", run: "true", env: {}, memoryBytes: 1, cpuMillis: null, timeoutMs: 1000, services: [], tree: "t".repeat(32), repos: [] } as unknown as CheckArgs).spec.imagePullSecrets).toBeUndefined();
  });

  it("holds no pull secret in a namespace before its client has a reader", () => {
    expect(clientManifests(cfg, shop, "checks").some((x) => x.body.kind === "Secret")).toBe(false);
  });

  describe("a check's pod", () => {
    const args: CheckArgs = {
      clientId: "c1",
      name: "afk-check-0a1b2c3d",
      image: "aquasec/trivy:0.60.0",
      run: "trivy image --image-src remote zot/x",
      env: {},
      memoryBytes: 512 * 1024 ** 2,
      cpuMillis: null,
      timeoutMs: 120_000,
      services: [],
      tree: "t".repeat(32),
      repos: [],
    } as unknown as CheckArgs;

    it("pulls with its client's reader, and mounts no secret but where it reads the cell's Zot itself", () => {
      const plain = checkPod(cfg, shop, args);
      expect(plain.spec.imagePullSecrets).toEqual([{ name: "zot-pull" }]);
      expect(plain.spec.volumes.some((v: any) => v.secret)).toBe(false);
      const scan = checkPod(cfg, shop, { ...args, env: { AFK_CELL_ZOT_READ: "1", DOCKER_CONFIG: "/elsewhere" } });
      expect(scan.spec.volumes).toContainEqual({ name: "zot-pull", secret: { secretName: "zot-pull", defaultMode: 0o400, items: [{ key: ".dockerconfigjson", path: "config.json" }] } });
      const c = scan.spec.containers[0];
      expect(c.volumeMounts).toContainEqual({ name: "zot-pull", mountPath: "/afk-zot", readOnly: true });
      expect(c.env.filter((e: any) => e.name === "DOCKER_CONFIG")).toEqual([{ name: "DOCKER_CONFIG", value: "/afk-zot" }]);
      // Only the check's own container reads it.
      expect(scan.spec.initContainers.some((i: any) => (i.volumeMounts ?? []).some((m: any) => m.name === "zot-pull"))).toBe(false);
    });

    // Only a scan the hub makes gets the reader (AFK-6330): a repo's checks.yaml naming the switch, file-wide or on a check, mounts nothing.
    it("mounts its client's reader for the hub's scan alone, never for a checks.yaml that names the switch", () => {
      const file = parseChecks("image: alpine:3\nenv:\n  AFK_CELL_ZOT_READ: 1\nchecks:\n  t:\n    run: trivy image zot/x\n    env:\n      AFK_CELL_ZOT_READ: \"1\"\n");
      const env = checkEnv(file, file.checks[0]);
      expect(env.AFK_CELL_ZOT_READ).toBeUndefined();
      const declared = checkPod(cfg, shop, { ...args, env });
      expect(declared.spec.volumes.some((v: any) => v.secret)).toBe(false);
      expect(declared.spec.containers[0].env.some((e: any) => e.name === "DOCKER_CONFIG")).toBe(false);
      const spec = scanCheck({ name: "trivy-x", image: "aquasec/trivy:0.60.0", command: "trivy image zot/x", timeoutMs: 120_000, memoryBytes: 512 * 1024 ** 2, env: { AFK_CELL_ZOT_READ: "1" } });
      const scan = checkPod(cfg, shop, { ...args, env: checkEnv(spec.file, spec.check) });
      expect(scan.spec.volumes.some((v: any) => v.secret?.secretName === "zot-pull")).toBe(true);
    });
  });
});

// helm's own bcrypt, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!helm)("a reader's hash", () => {
  it("is a bcrypt hash from helm's htpasswd, of a password that never reaches its arguments", async () => {
    const agent = new Agent(cfg, fake().kube);
    agent.helm = "helm";
    const h = await agent.bcrypt('pa"ss:w$rd');
    expect(h).toMatch(/^\$2[aby]\$10\$[./A-Za-z0-9]{53}$/);
  });
});
