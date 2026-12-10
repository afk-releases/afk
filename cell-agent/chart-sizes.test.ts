import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

// helm is on the machine wherever the charts check runs it (scripts/helm-bin.sh).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

type Doc = { kind: string; metadata: { name: string }; data?: Record<string, string>; spec: any };

/**
 * The cell chart's memory and disk figures are values (AFK-8994), each with
 * its source beside it in values.yaml, so an installation sets its own
 * without a fork: the agent's memory and /tmp, Zot's memory, disk and
 * retention, and BuildKit's memory.
 */
describe.skipIf(!helm)("the cell chart's memory and disk values (AFK-8994)", () => {
  const render = (part: string, ...set: string[]): Doc[] => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-chart-sizes-"));
    try {
      cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      writeFileSync(path.join(dir, "v.yaml"), "name: fixture\nhub: { machines: https://m.example.test, join: https://j.example.test }\nzot: { hostname: zot.fixture.example.test }\n");
      const out = helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-fixture", "-f", path.join(dir, "v.yaml"), "--set", `part=${part}`, ...set.flatMap((s) => ["--set", s])]);
      return parseAllDocuments(out)
        .map((d) => d.toJS() as Doc)
        .filter(Boolean);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const find = (docs: Doc[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name)!;
  const container = (docs: Doc[], name: string, c: string) => find(docs, "Deployment", name).spec.template.spec.containers.find((x: any) => x.name === c);
  const volume = (docs: Doc[], name: string, v: string) => find(docs, "Deployment", name).spec.template.spec.volumes.find((x: any) => x.name === v);
  const policies = (docs: Doc[]) => JSON.parse(find(docs, "ConfigMap", "zot-config").data!["config.json"]).storage.retention.policies as { repositories: string[]; keepTags: { patterns?: string[]; mostRecentlyPushedCount: number }[] }[];
  const kept = (docs: Doc[], repo: string, pattern?: string) =>
    policies(docs)
      .find((p) => p.repositories.includes(repo))!
      .keepTags.filter((k) => (pattern ? k.patterns?.includes(pattern) : true))
      .map((k) => k.mostRecentlyPushedCount);

  it("renders the agent's memory and /tmp from agent.memory and agent.tmp, its request its limit", () => {
    const docs = render("cell");
    expect(container(docs, "afk-cell-agent", "agent").resources).toEqual({ requests: { cpu: "25m", memory: "1Gi" }, limits: { memory: "1Gi" } });
    expect(volume(docs, "afk-cell-agent", "tmp").emptyDir).toEqual({ sizeLimit: "4Gi" });
    const raised = render("cell", "agent.memory.limit=2Gi", "agent.tmp=8Gi");
    expect(container(raised, "afk-cell-agent", "agent").resources).toEqual({ requests: { cpu: "25m", memory: "2Gi" }, limits: { memory: "2Gi" } });
    expect(volume(raised, "afk-cell-agent", "tmp").emptyDir).toEqual({ sizeLimit: "8Gi" });
  });

  it("renders Zot's memory from zot.memory, its request its limit", () => {
    expect(container(render("cell"), "zot", "zot").resources).toEqual({ requests: { cpu: "50m", memory: "1Gi" }, limits: { memory: "1Gi" } });
    expect(container(render("cell", "zot.memory.limit=2Gi"), "zot", "zot").resources).toEqual({ requests: { cpu: "50m", memory: "2Gi" }, limits: { memory: "2Gi" } });
  });

  it("renders Zot's disk from zot.storage, and its retention from zot.keepReleases and zot.keepTags with no default of the template's own", () => {
    const docs = render("cell");
    expect(find(docs, "PersistentVolumeClaim", "zot-data").spec.resources.requests.storage).toBe("30Gi");
    expect(kept(docs, "release/**", "^_built-[0-9a-f]{12}$")).toEqual([3]);
    expect(kept(docs, "afk/**")).toEqual([3, 3]);
    expect(kept(docs, "afk/agent")).toEqual([10, 10]);
    expect(kept(docs, "**")).toEqual([10]);
    const raised = render("cell", "zot.storage=64Gi", "zot.keepReleases=5", "zot.keepTags=20");
    expect(find(raised, "PersistentVolumeClaim", "zot-data").spec.resources.requests.storage).toBe("64Gi");
    expect(kept(raised, "release/**", "^_built-[0-9a-f]{12}$")).toEqual([5]);
    expect(kept(raised, "afk/**")).toEqual([5, 5]);
    expect(kept(raised, "afk/agent")).toEqual([20, 20]);
    expect(kept(raised, "**")).toEqual([20]);
  });

  it("renders BuildKit's memory from buildkit.resources", () => {
    const pod = (docs: Doc[]) => container(docs, "buildkit", "buildkitd").resources;
    expect(pod(render("cell"))).toEqual({ requests: { cpu: "500m", memory: "1Gi" }, limits: { memory: "6Gi" } });
    expect(pod(render("cell", "buildkit.resources.limits.memory=12Gi")).limits).toEqual({ memory: "12Gi" });
  });

  it("renders the open BuildKit's GC with a floor of an eighth and a cap at the disk's size unless buildkit.gc names one (AFK-9644)", () => {
    const toml = (docs: Doc[]) => find(docs, "ConfigMap", "buildkitd").data!["buildkitd.toml"];
    // A cap at half the disk took the day's apt-get upgrade records, which the agent's prune leaves,
    // and so did no cap at all: with a floor alone BuildKit deletes a record after every build.
    const plain = toml(render("cell", "buildkit.storage=64Gi"));
    expect(plain).toContain('minFreeSpace = "8GB"');
    expect(plain).toContain('maxUsedSpace = "64GB"');
    const capped = toml(render("cell", "buildkit.gc.maxUsedSpace=40GB", "buildkit.gc.minFreeSpace=6GB"));
    expect(capped).toContain('maxUsedSpace = "40GB"');
    expect(capped).toContain('minFreeSpace = "6GB"');
    // A size not in Gi keeps the floor the charts before AFK-1335 fixed, under a cap no disk reaches.
    const unsized = toml(render("cell", "buildkit.storage=64G"));
    expect(unsized).toContain('minFreeSpace = "5GB"');
    expect(unsized).toContain('maxUsedSpace = "1PB"');
  });
});
