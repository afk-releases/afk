import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { gatewayReplicasOf } from "./agent.mts";
import { pooledAgent } from "./pooled-cell.fixture.ts";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

const pod = (name: string, extra: { phase?: string; limit?: string; terminated?: Record<string, unknown>; deleting?: boolean } = {}) => ({
  metadata: { name, ...(extra.deleting ? { deletionTimestamp: "2026-11-11T18:00:00Z" } : {}) },
  spec: { containers: [{ name: "envoy", resources: { requests: { memory: "64Mi" }, ...(extra.limit ? { limits: { memory: extra.limit } } : {}) } }] },
  status: {
    phase: extra.phase ?? "Running",
    containerStatuses: [{ name: "envoy", ...(extra.terminated ? { lastState: { terminated: extra.terminated } } : {}) }],
  },
});
const usage = (name: string, memory: string) => ({ metadata: { name }, containers: [{ name: "envoy", usage: { cpu: "14m", memory } }] });

describe("the agent reads its gateway replicas' memory (AFK-6687)", () => {
  it("reads each running replica's working set, its own limit and its last OOM kill", () => {
    const pods = [
      pod("afk-gateway-a", { limit: "256Mi", terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: "2026-11-11T11:07:32Z" } }),
      pod("afk-gateway-b", { limit: "256Mi", terminated: { reason: "Error", exitCode: 1, finishedAt: "2026-11-10T09:00:00Z" } }),
      // No reading of it yet, and no limit in its spec.
      pod("afk-gateway-c"),
      // Neither a pod going, nor one not yet running, says anything.
      pod("afk-gateway-d", { limit: "256Mi", deleting: true }),
      pod("afk-gateway-e", { limit: "256Mi", phase: "Pending" }),
    ];
    // `kubectl top` on Dev Squad's cell, 11 Nov 2026, in the units the metrics API gives.
    const metrics = [usage("afk-gateway-a", "219224Ki"), usage("afk-gateway-b", "204Mi"), usage("afk-gateway-d", "100Mi")];
    expect(gatewayReplicasOf(pods, metrics)).toEqual([
      { pod: "afk-gateway-a", workingSetBytes: 219224 * 1024, limitBytes: 256 * 2 ** 20, oomKilledAt: "2026-11-11T11:07:32Z" },
      { pod: "afk-gateway-b", workingSetBytes: 204 * 2 ** 20, limitBytes: 256 * 2 ** 20, oomKilledAt: null },
      { pod: "afk-gateway-c", workingSetBytes: null, limitBytes: null, oomKilledAt: null },
    ]);
  });

  it("reads the metrics API at most every 30 s, and reads OOM kills without it", async () => {
    const agent = pooledAgent();
    const list = agent.kube.list.bind(agent.kube);
    let metricsCalls = 0;
    let refuse = true;
    agent.kube.list = async (p) => {
      if (p.startsWith("/apis/metrics.k8s.io/")) {
        metricsCalls++;
        if (refuse) throw new Error(`GET ${p}: 404 the server could not find the requested resource`);
      }
      return list(p);
    };
    const first = await agent.gatewayMemory();
    expect(first).toEqual([{ pod: "afk-gateway-1", workingSetBytes: null, limitBytes: 512 * 2 ** 20, oomKilledAt: "2026-11-11T11:07:32Z" }]);
    refuse = false;
    expect(await agent.gatewayMemory()).toBe(first);
    expect(metricsCalls).toBe(1);
    agent.gatewayMemoryAt!.at -= 30_000;
    expect((await agent.gatewayMemory())[0].workingSetBytes).toBe(214 * 2 ** 20);
    expect(metricsCalls).toBe(2);
  });
});

// The chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!helm)("the cell chart bounds its gateway's memory by what it renders (AFK-6687)", () => {
  const ROOT = path.join(__dirname, "..");
  const render = (chart: "cell" | "integration", values = "", part = "cell") => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-gateway-chart-"));
    try {
      cpSync(path.join(ROOT, `deploy/${chart}/chart`), path.join(dir, "c"), { recursive: true });
      if (chart === "cell") {
        // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
        stampStandIn(path.join(dir, "c"));
      }
      writeFileSync(path.join(dir, "v.yaml"), values);
      const args =
        chart === "cell"
          ? ["-f", path.join(ROOT, "examples/azure/cells/example/values.yaml"), "--set", `part=${part}`]
          : ["env=do-copy-081d33c-3fa9", "image=hub", "host=integration-afk.cell.afk.example.com", "gateway.name=cell", "gateway.namespace=cell", "cell.runner=runner", "cell.toolchain.image=toolchain", "installWait=25"].flatMap((s) => ["--set", s]);
      const out = helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-example", ...args, "-f", path.join(dir, "v.yaml")]);
      return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const envoyOf = (docs: any[]) => docs.find((d) => d.kind === "Deployment" && d.metadata.name === "afk-gateway").spec.template.spec.containers.find((c: any) => c.name === "envoy");
  const workers = (c: any) => c.args[c.args.indexOf("--concurrency") + 1];

  it("runs envoy at two workers under a 512Mi limit, whatever the node, and a cell's own values set either", () => {
    const envoy = envoyOf(render("cell"));
    expect(workers(envoy)).toBe("2");
    expect(envoy.resources.limits.memory).toBe("512Mi");
    // The cell's own parts ask their limits (AFK-2626).
    expect(envoy.resources.requests.memory).toBe("512Mi");
    const own = envoyOf(render("cell", "gateway: { concurrency: 3, memoryLimit: 768Mi }\n"));
    expect(workers(own)).toBe("3");
    expect(own.resources.limits.memory).toBe("768Mi");
  });

  it("lets the agent read pods' metrics in its own namespace, from the release it upgrades itself", () => {
    const role = render("cell").find((d) => d.kind === "Role" && d.metadata.name === "afk-cell-agent");
    expect(role.rules).toContainEqual({ apiGroups: ["metrics.k8s.io"], resources: ["pods"], verbs: ["get", "list"] });
    expect(render("cell", "", "fence").some((d) => d.rules?.some((r: any) => r.apiGroups?.includes("metrics.k8s.io")))).toBe(false);
  });

  it("runs integration's slim cell's gateway at two workers too", () => {
    expect(workers(envoyOf(render("integration")))).toBe("2");
  });

  // The agent works the gateway's bounds out from that limit (AFK-8988), so each chart hands it the same figure.
  const agentMemoryOf = (docs: any[]) =>
    docs
      .find((d) => d.kind === "Deployment" && d.metadata.name === "afk-cell-agent")
      .spec.template.spec.containers.flatMap((c: any) => c.env ?? [])
      .find((e: any) => e.name === "CELL_GATEWAY_MEMORY")?.value;

  it("hands the agent the gateway's own memory limit, in each chart and as a cell's values set it", () => {
    for (const docs of [render("cell"), render("cell", "gateway: { memoryLimit: 768Mi }\n"), render("integration"), render("integration", "cell: { gatewayMemoryLimit: 384Mi }\n")]) {
      expect(agentMemoryOf(docs)).toBe(envoyOf(docs).resources.limits.memory);
    }
    expect(envoyOf(render("integration")).resources.limits.memory).toBe("256Mi");
  });
});
