import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { stampStandIn } from "../../../cell-agent/chart-image.fixture";
import { helmTemplate } from "./helm-template.fixture";
import { Agent, readConfig, type Kube } from "../../../cell-agent/agent.mts";

// afk on one node (AFK-13695): the hub and its cell from values alone, with a
// single copy of each part and no disruption budget, since a budget of one
// on a single replica blocks every drain of the node.

const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");
type Doc = { kind: string; metadata: { name: string }; spec?: any };

/** Every document a render gives, read. */
function docs(out: string): Doc[] {
  return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as Doc[];
}

function hub(extra: string): Doc[] {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-hub-"));
  try {
    writeFileSync(path.join(dir, "v.yaml"), extra);
    return docs(helmTemplate(["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, "examples/azure/hub/values.yaml"), "-f", path.join(dir, "v.yaml")]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function cell(extra: string, sessions = "{ memory: 12Gi }"): Doc[] {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-cell-"));
  try {
    cpSync(path.join(ROOT, "deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
    stampStandIn(path.join(dir, "c"));
    writeFileSync(path.join(dir, "v.yaml"), `name: one\nhub: { machines: https://m.example.test, join: https://j.example.test }\nzot: { hostname: zot.one.example.test }\nsessions: ${sessions}\n${extra}`);
    return docs(helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-one", "-f", path.join(dir, "v.yaml"), "--set", "part=cell"]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The local sample's cell as up.sh hands it to the cell's install: its values.yaml, with `extra` written over it. */
function sampleCell(extra = ""): Doc[] {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-cell-"));
  try {
    cpSync(path.join(ROOT, "deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
    stampStandIn(path.join(dir, "c"));
    writeFileSync(path.join(dir, "v.yaml"), extra);
    return docs(helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-local", "-f", path.join(ROOT, "deploy/local/cells/local/values.yaml"), "-f", path.join(dir, "v.yaml"), "--set", "part=cell"]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const of = (all: Doc[], kind: string, name: string) => all.find((d) => d.kind === kind && d.metadata.name === name);
const budgets = (all: Doc[]) => all.filter((d) => d.kind === "PodDisruptionBudget").map((d) => d.metadata.name);

describe.skipIf(!helm)("afk's hub and cell on one node, from values alone (AFK-13695)", () => {
  it("renders one hub server, one afk-pg instance and one door proxy, with no budget for any", () => {
    const one = hub("server: { replicas: 1 }\npostgres: { instances: 1 }\ndoor: { replicas: 1 }\n");
    expect(of(one, "Deployment", "afk-hub")?.spec.replicas).toBe(1);
    expect(of(one, "Cluster", "afk-pg")?.spec).toMatchObject({ instances: 1, enablePDB: false });
    const proxy = of(one, "EnvoyProxy", "afk-hub-door")?.spec.provider.kubernetes;
    expect(proxy.envoyDeployment.replicas).toBeUndefined();
    expect(proxy.envoyPDB).toBeUndefined();
    expect(budgets(one)).toEqual([]);
  });

  it("renders one gateway, one resolver and one BuildKit in the cell, with no budget for either, and two of each with budgets as before", () => {
    const one = cell("gateway: { replicas: 1 }\ndns: { replicas: 1 }\n");
    expect(of(one, "Deployment", "afk-gateway")?.spec.replicas).toBe(1);
    expect(of(one, "Deployment", "afk-dns")?.spec.replicas).toBe(1);
    // BuildKit's one Deployment, which the agent scales between none and one.
    expect(one.filter((d) => d.kind === "Deployment" && d.metadata.name.startsWith("buildkit")).map((d) => [d.metadata.name, d.spec.replicas])).toEqual([["buildkit", undefined]]);
    expect(budgets(one)).toEqual([]);
    const two = cell("");
    expect(of(two, "Deployment", "afk-gateway")?.spec.replicas).toBe(2);
    expect(of(two, "Deployment", "afk-dns")?.spec.replicas).toBe(2);
    expect(budgets(two).sort()).toEqual(["afk-dns", "afk-gateway"]);
  });

  it("hands the agent the percentile its sessions are sized at, and refuses one outside 50 to 99", () => {
    const env = (all: Doc[]) => of(all, "Deployment", "afk-cell-agent")?.spec.template.spec.containers[0].env as { name: string; value: string }[];
    const sessions = (all: Doc[]) => JSON.parse(env(all).find((e) => e.name === "CELL_SESSIONS")!.value);
    expect(sessions(cell("", "{ memory: 12Gi, learnedPercentile: 50 }")).learnedPercentile).toBe(50);
    expect(sessions(cell(""))).not.toHaveProperty("learnedPercentile");
    for (const bad of ["49", "100", "62.5", "p50"]) expect(() => cell("", `{ memory: 12Gi, learnedPercentile: ${bad} }`)).toThrow(/sessions.learnedPercentile is .*: name a whole number from 50 to 99/);
  });

  it("has the local sample's cell report the median as its percentile, or the one up.sh writes over it, and a cell naming none report none (AFK-13820)", async () => {
    // The agent's env as the chart renders it, with the namespace the kubelet fills from the pod, and no keeps disk, which only the pod mounts.
    const env = (all: Doc[]) => {
      const rendered = of(all, "Deployment", "afk-cell-agent")!.spec.template.spec.containers[0].env as { name: string; value?: string; valueFrom?: { fieldRef?: { fieldPath: string } } }[];
      const named = rendered.flatMap((e) => (e.value !== undefined ? [[e.name, e.value]] : e.valueFrom?.fieldRef?.fieldPath === "metadata.namespace" ? [[e.name, "afk-cell-local"]] : []));
      return { ...Object.fromEntries(named), CELL_KEEP_DIR: "" };
    };
    const kube = { list: async () => [], text: async () => "", watch: () => new Promise(() => {}) } as unknown as Kube;
    const reported = async (all: Doc[]) => (await new Agent(readConfig(env(all)), kube).sessionReport())?.learnedPercentile;
    expect(await reported(sampleCell())).toBe(50);
    expect(await reported(sampleCell("sessions: { learnedPercentile: 75 }\n"))).toBe(75);
    // Every other cell sizes at the hub's p95 unless its values name another.
    expect(await reported(cell(""))).toBeUndefined();
  });
});
