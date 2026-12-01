import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The mark of the rounds in which the agent took its hub's orders (AFK-6062),
 * which a fence delivery reads to tell an agent that runs but takes no orders
 * from one upgrading itself. A whole round runs with its hub and cluster
 * stood in for: hello, poll, the orders applied, the chart taken, the mark.
 */
const { Agent, ORDERS_MARK, ordersMark, readConfig } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;

const cfg = readConfig({
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://m.test",
  HUB_JOIN: "https://j.test",
  CELL_ZOT_HOST: "zot.fixture.test",
  CELL_CLIENT_ROLE: "r",
  CELL_CHART_VERSION: "0.2.0",
});
const chart = { version: "0.3.0", digest: "sha256:feed" };
const MARK_PATH = `/api/v1/namespaces/afk-cell-fixture/configmaps/${ORDERS_MARK}`;

/** An agent over a stand-in hub and cluster: what it writes, and the charts it was named. */
function agentWith(o: { hello?: () => Promise<any>; reconcile?: () => Promise<void>; apply?: (p: string, body: any) => Promise<any> } = {}) {
  const marks: any[] = [];
  const kube = {
    apply: async (p: string, body: any) => {
      if (p === MARK_PATH) marks.push(body);
      return o.apply ? o.apply(p, body) : body;
    },
    get: async () => null,
    list: async () => [],
  } as unknown as Kube;
  const agent = new Agent(cfg, kube);
  const charts: (string | null)[] = [];
  agent.renewIfDue = async () => {};
  agent.hello = (o.hello ?? (async () => ({ clients: [], chart }))) as never;
  agent.call = (async () => ({ chart })) as never;
  agent.reconcile = (o.reconcile ?? (async () => {})) as never;
  agent.syncWildcard = async () => {};
  agent.rewatchCheckPods = async () => {};
  agent.sweepCheckPods = async () => {};
  agent.sweepBuildPods = async () => {};
  agent.idleBuildKit = async () => {};
  agent.sessionReport = (async () => null) as never;
  agent.sendPodEnds = async () => {};
  agent.releaseOrphanClaims = async () => {};
  agent.upgradeTo = async (c) => {
    charts.push(c?.version ?? null);
  };
  return { agent, marks, charts };
}

describe("an agent's mark of the orders it took (AFK-6062)", () => {
  it("is written after a round whose hello and poll were applied, naming its chart, and the chart named is taken", async () => {
    const { agent, marks, charts } = agentWith();
    const before = Date.now();
    await agent.round();
    expect(charts).toEqual(["0.3.0", "0.3.0"]);
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ kind: "ConfigMap", metadata: { name: ORDERS_MARK, namespace: "afk-cell-fixture", labels: { "afk.dev-squad.com/cell": "fixture" } }, data: { chart: "0.2.0" } });
    expect(Date.parse(marks[0].data.at)).toBeGreaterThanOrEqual(before);
    expect(marks[0].data.refusedUnsigned).toBeUndefined();
  });

  it("is not written by an agent that can't reach its hub", async () => {
    const { agent, marks, charts } = agentWith({ hello: async () => Promise.reject(new Error("fetch failed")) });
    await expect(agent.round()).rejects.toThrow("fetch failed");
    expect(marks).toEqual([]);
    expect(charts).toEqual([]);
  });

  it("is not written where reconciling the orders throws, though the chart they name is still taken", async () => {
    const { agent, marks, charts } = agentWith({ reconcile: async () => Promise.reject(new Error("namespaces is forbidden")) });
    await expect(agent.round()).rejects.toThrow("namespaces is forbidden");
    expect(charts).toEqual(["0.3.0"]);
    expect(marks).toEqual([]);
  });

  it("never ends or holds a round where its write fails or hangs", async () => {
    const failing = agentWith({ apply: async () => Promise.reject(new Error("configmaps is forbidden")) });
    await expect(failing.agent.round()).resolves.toBeUndefined();
    expect(failing.marks).toHaveLength(1);
    const hanging = agentWith({ apply: () => new Promise(() => {}) });
    await expect(hanging.agent.round()).resolves.toBeUndefined();
    expect(hanging.charts).toEqual(["0.3.0", "0.3.0"]);
  });

  it("is written at most once a minute", async () => {
    const { agent, marks } = agentWith();
    await agent.round();
    await agent.round();
    expect(marks).toHaveLength(1);
    await agent.markOrders(Date.now() + 61_000);
    expect(marks).toHaveLength(2);
  });

  it("names a chart the real upgrade refused as unsigned, which a delivery then never puts back", async () => {
    // The chart the hub names, pulled by a stand-in helm, its digest the named one; the cell's Zot carries no manifest that holds it.
    const dir = mkdtempSync(path.join(tmpdir(), "orders-mark-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const helm = path.join(dir, "helm");
    writeFileSync(
      helm,
      `#!/usr/bin/env bash\necho "$*" >> "${dir}/calls"\n[ "$1" = pull ] || exit 0\nd=""; prev=""; for a in "$@"; do [ "$prev" = --destination ] && d=$a; prev=$a; done\nprintf chart > "$d/afk-cell-0.3.0.tgz"\n`,
    );
    chmodSync(helm, 0o755);
    const named = { version: "0.3.0", digest: `sha256:${createHash("sha256").update("chart").digest("hex")}` };
    const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ type: "spki", format: "pem" }).toString();
    const { agent, marks } = agentWith({ hello: async () => ({ clients: [], chart: named }) });
    agent.cfg = { ...cfg, releaseKey: key };
    agent.call = (async () => ({ chart: named })) as never;
    agent.upgradeTo = Agent.prototype.upgradeTo.bind(agent);
    agent.helm = helm;
    agent.zotRegistry = (() => ({ manifest: async () => Buffer.from(JSON.stringify({ layers: [] })), blob: async () => null })) as never;
    await agent.round();
    expect(readFileSync(path.join(dir, "calls"), "utf8")).not.toContain("upgrade");
    expect(marks[0].data).toMatchObject({
      refusedUnsigned: "0.3.0",
      refusedWhy: `afk/charts/afk-cell:0.3.0's manifest doesn't carry the package ${named.digest}`,
    });
    expect(ordersMark(cfg, new Date(0), null).data).toEqual({ chart: "0.2.0", at: "1970-01-01T00:00:00.000Z" });
  });
});
