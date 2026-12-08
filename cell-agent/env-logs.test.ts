import { describe, expect, it } from "vitest";
import { Agent, ENV_LOG_BYTES, envPodName, newestLogLines, readConfig, type Kube } from "./agent.mts";
import { CELL_READ_LINES, environmentNamespace } from "./templates.mts";
import { MAX_MINUTES, SCAN_LINES } from "../src/lib/copy-log.ts";

/** The i-th second after 20:00 UTC on 8 Dec 2026, as a log's timestamp. */
const at = (i: number) => new Date(Date.UTC(2026, 11, 8, 20) + i * 1000).toISOString();

/**
 * `env-logs` (AFK-13434): an environment's pods' logs for `read_copy_log`,
 * against a fake cluster. Each container's log is read whole, as text, up
 * to its tail and byte bound, each line led by its timestamp and the pod's
 * name inside its virtual cluster, and nothing is filtered by its text here.
 */

const cfg = readConfig({
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
});
const NS = environmentNamespace(cfg, "acme", "do-copy-081d33c-ab12");

/** A host-side pod as a virtual cluster's syncer names it, with the name it has inside. */
const synced = (inside: string, containers: string[]) => ({
  metadata: { name: `${inside}-x-afk-x-vcluster`, annotations: { "vcluster.loft.sh/object-name": inside, "vcluster.loft.sh/object-namespace": "afk" } },
  spec: { containers: containers.map((name) => ({ name })) },
});

function cluster(logs: Record<string, string>) {
  const asked: string[] = [];
  const kube: Kube = {
    async get(p) {
      return p === `/api/v1/namespaces/${NS}` ? { metadata: { name: NS } } : null;
    },
    async list(p) {
      return p === `/api/v1/namespaces/${NS}/pods` ? [synced("afk-hub-6f9c7d-2kq4x", ["afk"]), synced("afk-integration-pg-0", ["postgres"]), { metadata: { name: "vcluster-0" }, spec: { containers: [{ name: "syncer" }] } }] : [];
    },
    async text(p) {
      asked.push(p);
      const pod = decodeURIComponent(p.split("/pods/")[1].split("/log")[0]);
      if (pod === "vcluster-0") throw new Error("GET log: 500 the kubelet didn't answer");
      return logs[pod] ?? "";
    },
    apply: async (_p, b) => b,
    create: async (_p, b) => b,
    patch: async (_p, b) => b,
    remove: async () => {},
  };
  const agent = new Agent(cfg, kube);
  agent.served.set("acme", { id: "acme", slug: "acme", name: "Acme" });
  return { agent, asked };
}

const ARGS = { clientId: "acme", product: "acme", env: "do-copy-081d33c-ab12", virtual: true };

describe("env-logs (AFK-13434)", () => {
  it("reads a container's log whole as text, past the 4,000 characters its JSON getter kept", async () => {
    const long = Array.from({ length: 200 }, (_, i) => `${at(i)} starter wave line ${i} ${"x".repeat(40)}`).join("\n");
    expect(long.length).toBeGreaterThan(4_000);
    const { agent } = cluster({ "afk-hub-6f9c7d-2kq4x-x-afk-x-vcluster": `${long}\n` });
    const got = (await agent.envAct("env-logs", { ...ARGS, pod: "afk-hub" })) as { lines: string[] };
    expect(got.lines).toHaveLength(200);
    expect(got.lines[0]).toBe(`2026-12-08T20:00:00.000Z afk-hub-6f9c7d-2kq4x/afk starter wave line 0 ${"x".repeat(40)}`);
    expect(got.lines[199]).toContain("starter wave line 199");
  });

  it("names a pod as it is inside its virtual cluster, and keeps to those whose name holds `pod`", async () => {
    const { agent, asked } = cluster({
      "afk-hub-6f9c7d-2kq4x-x-afk-x-vcluster": "2026-12-08T20:00:02Z hub said\n",
      "afk-integration-pg-0-x-afk-x-vcluster": "2026-12-08T20:00:01Z pg said\n",
    });
    const hub = (await agent.envAct("env-logs", { ...ARGS, pod: "afk-hub" })) as { lines: string[] };
    expect(hub.lines).toEqual(["2026-12-08T20:00:02Z afk-hub-6f9c7d-2kq4x/afk hub said"]);
    expect(asked).toHaveLength(1);
    // The host-side name holds "x-afk-x", which no pod inside is named for.
    expect(((await agent.envAct("env-logs", { ...ARGS, pod: "x-afk-x" })) as { lines: string[] }).lines).toEqual([]);
  });

  it("asks for timestamps, the window, the tail and the byte bound, and merges every container in time order", async () => {
    const { agent, asked } = cluster({
      "afk-hub-6f9c7d-2kq4x-x-afk-x-vcluster": "2026-12-08T20:00:03Z hub later\n2026-12-08T20:00:01Z hub earlier\n",
      "afk-integration-pg-0-x-afk-x-vcluster": "2026-12-08T20:00:02Z pg between\n",
    });
    const got = (await agent.envAct("env-logs", { ...ARGS, sinceSeconds: 600, tailLines: 2 })) as { logs: true; lines: string[]; scanFull: string[]; errors: { where: string; error: string }[]; cut: number };
    expect(got.logs).toBe(true);
    expect(got.lines.map((l) => l.split(" ").slice(2).join(" "))).toEqual(["hub earlier", "pg between", "hub later"]);
    const q = new URLSearchParams(asked[0].split("?")[1]);
    expect(Object.fromEntries(q)).toEqual({ container: "afk", sinceSeconds: "600", tailLines: "2", timestamps: "true", limitBytes: String(ENV_LOG_BYTES) });
    // The hub's read stopped at its tail, so its older lines weren't read.
    expect(got.scanFull).toEqual(["afk-hub-6f9c7d-2kq4x/afk"]);
    // A container that couldn't be read is named, and the rest still come back.
    expect(got.errors).toEqual([{ where: "vcluster-0/syncer", error: "GET log: 500 the kubelet didn't answer" }]);
    expect(got.cut).toBe(0);
  });

  it("holds the tail to read_cell's most and the window to a day, whatever it is asked", async () => {
    const { agent, asked } = cluster({});
    await agent.envAct("env-logs", { ...ARGS, pod: "afk-hub", sinceSeconds: 10 * 24 * 3600, tailLines: 1_000_000 });
    const q = new URLSearchParams(asked[0].split("?")[1]);
    expect(q.get("tailLines")).toBe(String(CELL_READ_LINES));
    expect(q.get("sinceSeconds")).toBe(String(24 * 3600));
  });

  it("reads the whole window and tail the hub asks for, unclamped", async () => {
    const { agent, asked } = cluster({});
    await agent.envAct("env-logs", { ...ARGS, pod: "afk-hub", sinceSeconds: MAX_MINUTES * 60, tailLines: SCAN_LINES });
    const q = new URLSearchParams(asked[0].split("?")[1]);
    expect(q.get("tailLines")).toBe(String(SCAN_LINES));
    expect(q.get("sinceSeconds")).toBe(String(MAX_MINUTES * 60));
  });

  it("says the namespace is missing, as every act does, where it is gone", async () => {
    const { agent } = cluster({});
    expect(await agent.envAct("env-logs", { ...ARGS, env: "do-copy-0000000-ffff" })).toEqual({ missing: environmentNamespace(cfg, "acme", "do-copy-0000000-ffff") });
  });
});

describe("envPodName and newestLogLines (AFK-13434)", () => {
  it("takes the syncer's name where there is one, else the pod's own", () => {
    expect(envPodName(synced("afk-hub-1", ["afk"]))).toBe("afk-hub-1");
    expect(envPodName({ metadata: { name: "api-7" } })).toBe("api-7");
  });

  it("keeps the newest lines, in time order, and counts what it left out", () => {
    const lines = Array.from({ length: CELL_READ_LINES + 3 }, (_, i) => ({ stamp: at(i), line: `line ${i}` }));
    const { kept, cut } = newestLogLines(lines.reverse());
    expect(cut).toBe(3);
    expect(kept[0]).toBe("line 3");
    expect(kept.at(-1)).toBe(`line ${CELL_READ_LINES + 2}`);
  });
});
