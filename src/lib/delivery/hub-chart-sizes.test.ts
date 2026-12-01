import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

// helm is on the machine wherever the charts check runs it (scripts/helm-bin.sh).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

/**
 * The hub chart's memory and disk figures are values (AFK-8994), each with
 * its source beside it in values.yaml, so an installation sets its own
 * without a fork: the server's memory, afk-home and the lander's scratch,
 * afk-pg's volumes and memory, and the hub's Zot's three containers.
 */
describe.skipIf(!helm)("the hub chart's memory and disk values (AFK-8994)", () => {
  const render = (...set: string[]): any[] => {
    const out = execFileSync(
      "helm",
      ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, "examples/azure/hub/values.yaml"), ...set.flatMap((s) => ["--set", s])],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean);
  };
  const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
  const server = (docs: any[]) => find(docs, "Deployment", "afk-hub").spec.template.spec;
  const zot = (docs: any[]) => (find(docs, "StatefulSet", "zot") ?? find(docs, "Deployment", "zot")).spec.template.spec;
  const memory = (docs: any[]) => Object.fromEntries(zot(docs).containers.map((c: any) => [c.name, [c.resources.requests.memory, c.resources.limits.memory]]));

  it("renders the server's memory, afk-home and the lander's scratch from server's values", () => {
    const docs = render();
    expect(server(docs).containers.find((c: any) => c.name === "afk").resources).toEqual({ requests: { cpu: "250m", memory: "2Gi" }, limits: { memory: "2Gi" } });
    expect(find(docs, "PersistentVolumeClaim", "afk-home").spec.resources.requests.storage).toBe("20Gi");
    // The lander's scratch is each pod's own wherever two servers share afk-home (AFK-1066).
    expect(server(render("server.replicas=2")).volumes.find((v: any) => v.name === "lander").emptyDir).toEqual({ sizeLimit: "20Gi" });
    const raised = render("server.replicas=2", "server.resources.limits.memory=8Gi", "server.storage=128Gi", "server.landerScratch=40Gi");
    expect(server(raised).containers.find((c: any) => c.name === "afk").resources.limits).toEqual({ memory: "8Gi" });
    expect(find(raised, "PersistentVolumeClaim", "afk-home").spec.resources.requests.storage).toBe("128Gi");
    expect(server(raised).volumes.find((v: any) => v.name === "lander").emptyDir).toEqual({ sizeLimit: "40Gi" });
    // In mode nfs, the share's own size.
    expect(find(render("server.replicas=2", "server.sharedHome.mode=nfs"), "PersistentVolumeClaim", "afk-home-shared").spec.resources.requests.storage).toBe("100Gi");
  });

  it("renders afk-pg's data and WAL volumes and its memory from postgres's values", () => {
    const pg = (docs: any[]) => find(docs, "Cluster", "afk-pg").spec;
    const docs = render();
    expect([pg(docs).storage.size, pg(docs).walStorage.size]).toEqual(["20Gi", "5Gi"]);
    expect(pg(docs).resources).toEqual({ requests: { cpu: "500m", memory: "1Gi" }, limits: { cpu: "1", memory: "1Gi" } });
    const raised = render("postgres.storage=64Gi", "postgres.walStorage=10Gi", "postgres.resources.requests.memory=2Gi", "postgres.resources.limits.memory=2Gi");
    expect([pg(raised).storage.size, pg(raised).walStorage.size]).toEqual(["64Gi", "10Gi"]);
    expect(pg(raised).resources.limits.memory).toBe("2Gi");
  });

  it("renders the hub's Zot's three containers' memory from zot.memory, each request its limit", () => {
    expect(memory(render())).toEqual({ zot: ["1Gi", "1Gi"], gate: ["256Mi", "256Mi"], disk: ["128Mi", "128Mi"] });
    expect(memory(render("zot.memory.zot.limit=2Gi", "zot.memory.gate.limit=512Mi"))).toEqual({ zot: ["2Gi", "2Gi"], gate: ["512Mi", "512Mi"], disk: ["128Mi", "128Mi"] });
  });

  it("keeps the hub's Zot's releases by zot.keepReleases, and its untagged manifests by zot.untaggedDelay, with no default of the template's own", () => {
    const retention = (docs: any[]) => JSON.parse(find(docs, "ConfigMap", "zot-config").data["config.json"]).storage.retention;
    const kept = (docs: any[]) => retention(docs).policies.find((p: any) => p.repositories.includes("**")).keepTags.map((k: any) => k.mostRecentlyPushedCount);
    expect([kept(render()), retention(render()).delay]).toEqual([[5, 5], "3h"]);
    const raised = render("zot.keepReleases=7", "zot.untaggedDelay=2h");
    expect([kept(raised), retention(raised).delay]).toEqual([[7, 7], "2h"]);
  });
});
