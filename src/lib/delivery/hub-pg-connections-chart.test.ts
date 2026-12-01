import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { afkPgConnections, HISTORY_PODS, HISTORY_POOL, type PgShape, primaryBackendsMi, serverPods } from "../store/connection-budget";
import { defaultPool } from "../store/driver";

// afk-pg's connections as the hub chart renders them (AFK-8993), where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

const EXAMPLE = path.join(ROOT, "examples/azure/hub/values.yaml");
const renderWith = (values: string, ...set: string[]) => {
  const out = execFileSync(
    "helm",
    ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", values, ...set.flatMap((s) => ["--set", s])],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
};
const render = (...set: string[]) => renderWith(EXAMPLE, ...set);
const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);

/** Each figure of the budget, read from what the chart renders. */
const shape = (docs: any[]): PgShape & { memoryMi: number } => {
  const cluster = find(docs, "Cluster", "afk-pg").spec;
  const deployment = find(docs, "Deployment", "afk-hub").spec;
  const env = Object.fromEntries(
    deployment.template.spec.containers.find((c: any) => c.name === "afk").env.map((e: any) => [e.name, e.value]),
  ) as Record<string, string>;
  const limits = new Set<number>((cluster.managed?.roles ?? []).map((r: any) => r.connectionLimit));
  expect(limits.size).toBeLessThanOrEqual(1);
  const memory = String(cluster.resources.limits.memory);
  const buffers = String(cluster.postgresql.parameters.shared_buffers);
  const mi = (v: string, unit: RegExp, by: number) => Number(v.replace(unit, "")) * by;
  return {
    maxConnections: Number(cluster.postgresql.parameters.max_connections),
    pool: env.AFK_PG_POOL ? Number(env.AFK_PG_POOL) : defaultPool(env.HARNESS_DB),
    serverPods: serverPods(deployment.replicas, deployment.strategy.type === "Recreate" ? 0 : deployment.strategy.rollingUpdate.maxSurge),
    history: env.AFK_HISTORY_DB ? { connectionLimit: [...limits][0], onPrimary: /@afk-pg-rw\./.test(env.AFK_HISTORY_DB) } : null,
    memoryMi: (/Gi$/.test(memory) ? mi(memory, /Gi$/, 1024) : mi(memory, /Mi$/, 1)) - (/GB$/.test(buffers) ? mi(buffers, /GB$/, 1024) : mi(buffers, /MB$/, 1)),
  };
};

describe.skipIf(!helm)("afk-pg's connections, as the hub chart renders them (AFK-8993)", () => {
  const shapes: [string, string[]][] = [
    ["the example at its defaults", []],
    ["two server replicas", ["server.replicas=2"]],
    ["two server replicas in mode nfs", ["server.replicas=2", "server.sharedHome.mode=nfs"]],
    ["two instances with history on", ["server.replicas=2", "postgres.instances=2", "postgres.history.enabled=true"]],
    ["one instance with history on", ["server.replicas=2", "postgres.history.enabled=true"]],
    ["a pool an installation names", ["server.replicas=2", "server.storePool=20"]],
  ];

  it.each(shapes)("holds every pool under max_connections less the superuser slots: %s", (_, set) => {
    const { primary, replica, room } = afkPgConnections(shape(render(...set)));
    expect(primary).toBeLessThanOrEqual(room);
    expect(replica).toBeLessThanOrEqual(room);
  });

  it("counts history where it lands: on the primary while afk-pg runs alone, else on the replica", () => {
    const alone = afkPgConnections(shape(render("postgres.history.enabled=true")));
    const off = afkPgConnections(shape(render()));
    expect(alone.primary - off.primary).toBe(8);
    expect(alone.replica).toBe(0);
    const two = afkPgConnections(shape(render("postgres.instances=2", "postgres.history.enabled=true")));
    expect(two.primary).toBe(off.primary);
    expect(two.replica).toBe(8);
  });

  it("counts a rollout's surge as one more pod, and none under Recreate or on one node", () => {
    expect(shape(render()).serverPods).toBe(1);
    expect(shape(render("server.replicas=2")).serverPods).toBe(2);
    expect(shape(render("server.replicas=2", "server.sharedHome.mode=nfs")).serverPods).toBe(3);
  });

  it("keeps the server's own ten where no installation names a pool, and hands one it names to the server", () => {
    expect(shape(render()).pool).toBe(10);
    expect(shape(render("server.storePool=20")).pool).toBe(20);
  });

  it("holds each history role's pool, at the pods that may hold one at once, within its connectionLimit", () => {
    const history = shape(render("postgres.history.enabled=true")).history;
    expect(HISTORY_POOL * HISTORY_PODS).toBeLessThanOrEqual(history!.connectionLimit);
  });

  it("fits the primary's backends in afk-pg's memory past shared_buffers at the example's defaults", () => {
    for (const set of [[], ["postgres.history.enabled=true"]]) {
      const s = shape(render(...set));
      expect(primaryBackendsMi(s)).toBeLessThanOrEqual(s.memoryMi);
    }
  });

  // The local sample (AFK-10248): history on, on its one instance. Its
  // backends fit afk-pg's limit, which is also its request, so
  // deploy/local/up.sh's BASE_MIB counts nothing more for them.
  it("fits the local sample's primary backends, history's included, in afk-pg's memory, whose request is its limit", () => {
    const docs = renderWith(path.join(ROOT, "deploy/local/hub/values.yaml"));
    const s = shape(docs);
    expect(s.history).toEqual({ connectionLimit: 4, onPrimary: true });
    expect(afkPgConnections(s).primary).toBeLessThanOrEqual(afkPgConnections(s).room);
    expect(primaryBackendsMi(s)).toBeLessThanOrEqual(s.memoryMi);
    const resources = find(docs, "Cluster", "afk-pg").spec.resources;
    expect(resources.requests.memory).toBe(resources.limits.memory);
  });

  // What deploy/local/up.sh applies once to an afk-pg made before history
  // was on: the chart's own initdb statements, as history-roles.py reads them
  // from the release's manifest, and as up.test.ts's stand-in manifest holds.
  it("gives deploy/local/history-roles.py the sample's roles' statements from the chart's render", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-history-"));
    try {
      const manifest = execFileSync(
        "helm",
        ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, "deploy/local/hub/values.yaml")],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 },
      );
      writeFileSync(path.join(dir, "manifest.yaml"), manifest);
      const db = execFileSync("python3", ["-I", path.join(ROOT, "deploy/local/history-roles.py"), path.join(dir, "manifest.yaml"), dir], { encoding: "utf8" });
      expect(db.trim()).toBe("afk");
      const role = (r: string) => [
        `ALTER ROLE ${r} SET default_transaction_read_only = on;`,
        `ALTER ROLE ${r} SET statement_timeout = '10s';`,
        `ALTER ROLE ${r} SET idle_in_transaction_session_timeout = '15s';`,
        `ALTER ROLE ${r} SET temp_file_limit = '1GB';`,
      ];
      expect(readFileSync(path.join(dir, "apply.sql"), "utf8").trim().split("\n")).toEqual([
        ...role("afk_history"),
        ...role("afk_history_client"),
        "ALTER ROLE afk_history_client SET track_activities = off;",
        "REVOKE EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) FROM PUBLIC;",
        "GRANT EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) TO afk;",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a pool of 40 at two replicas in mode nfs: three pods of 43 pass max_connections", () => {
    const { primary, room } = afkPgConnections(shape(render("server.replicas=2", "server.sharedHome.mode=nfs", "server.storePool=40")));
    expect(primary).toBeGreaterThan(room);
  });
});
