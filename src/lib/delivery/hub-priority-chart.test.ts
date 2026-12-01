import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";

// The hub's own parts first (AFK-2626), where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

describe.skipIf(!helm)("the hub chart's own parts in afk-platform (AFK-2626, always since AFK-10893)", () => {
  const render = (values: string, ...set: string[]) => {
    const out = execFileSync(
      "helm",
      ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, values), ...set.flatMap((s) => ["--set", s])],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  };
  const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
  const parts = (docs: any[]) => ({
    server: find(docs, "Deployment", "afk-hub").spec.template.spec,
    zot: find(docs, "StatefulSet", "zot")?.spec.template.spec ?? find(docs, "Deployment", "zot").spec.template.spec,
    pg: find(docs, "Cluster", "afk-pg").spec,
  });
  const sameMemory = (r: any) => expect(r.requests.memory).toBe(r.limits.memory);

  const readers = (docs: any[]) => ["afk-backup-reader", "afk-pg-disk"].map((n) => find(docs, "Deployment", n).spec.template.spec);
  const doorPod = (docs: any[]) => find(docs, "EnvoyProxy", "afk-hub-door").spec.provider?.kubernetes?.envoyDeployment?.pod;
  const rolling = (docs: any[]) => find(docs, "Deployment", "afk-hub").spec.strategy.rollingUpdate;

  it("takes no switch: the chart reads no platformPriority", () => {
    expect(readFileSync(path.join(ROOT, "deploy/hub/chart/values.yaml"), "utf8")).not.toMatch(/^platformPriority:/m);
    const { server, zot, pg } = parts(render("examples/azure/hub/values.yaml", "platformPriority=false"));
    for (const spec of [server, zot, pg]) expect(spec.priorityClassName).toBe("afk-platform");
  });

  // Two servers at their 8Gi limits on one node leave no room for a third (AFK-6631).
  // Readiness is the server's mark, leading or warm, with two servers; "up" with one (AFK-7701).
  it("probes readiness by the server's mark with two servers, and by its port with one", () => {
    const afk = (docs: any[]) => find(docs, "Deployment", "afk-hub").spec.template.spec.containers.find((c: any) => c.name === "afk");
    const two = afk(render("examples/azure/hub/values.yaml", "server.replicas=2"));
    expect(two.readinessProbe).toEqual({ exec: { command: ["test", "-e", "/tmp/afk-ready"] }, periodSeconds: 2 });
    expect(two.env).toContainEqual({ name: "AFK_READY_FILE", value: "/tmp/afk-ready" });
    expect(two.startupProbe.tcpSocket).toEqual({ port: "http" });
    expect(two.livenessProbe.tcpSocket).toEqual({ port: "http" });
    const one = afk(render("examples/azure/hub/values.yaml"));
    expect(one.readinessProbe).toEqual({ tcpSocket: { port: "http" }, periodSeconds: 10 });
    expect(one.env.some((e: any) => e.name === "AFK_READY_FILE")).toBe(false);
  });

  it("rolls two servers on one node one at a time, and surges in mode nfs", () => {
    expect(rolling(render("examples/azure/hub/values.yaml", "server.replicas=2"))).toEqual({ maxSurge: 0, maxUnavailable: 1 });
    const nfs = render("examples/azure/hub/values.yaml", "server.replicas=2", "server.sharedHome.mode=nfs");
    expect(rolling(nfs)).toEqual({ maxSurge: 1, maxUnavailable: 0 });
  });

  it("puts the door's proxy and the two readers in afk-platform, keeping the door's own settings", () => {
    const docs = render("examples/azure/hub/values.yaml");
    for (const spec of readers(docs)) expect(spec.priorityClassName).toBe("afk-platform");
    expect(doorPod(docs)).toEqual({ priorityClassName: "afk-platform" });
    const local = render("deploy/local/hub/values.yaml");
    expect(doorPod(local)).toEqual({ priorityClassName: "afk-platform" });
    expect(find(local, "EnvoyProxy", "afk-hub-door").spec.provider.kubernetes.envoyService.type).toBe("NodePort");
    const aws = find(render("examples/aws/hub/values.yaml"), "EnvoyProxy", "afk-hub-door").spec.provider.kubernetes;
    expect(aws.envoyService.loadBalancerClass).toBe("service.k8s.aws/nlb");
    expect(aws.envoyDeployment.pod).toEqual({ priorityClassName: "afk-platform" });
  });

  it("gives OpenBao and the cluster-base bundle's parts the class, with no switch in hub.env", () => {
    const hub = readFileSync(path.join(ROOT, "deploy/hub/install.sh"), "utf8");
    expect(hub).toContain("OPENBAO_CLASS=(--set server.priorityClassName=afk-platform)");
    expect(hub.match(/-f "\$TMP\/openbao-values.yaml" \$\{OPENBAO_CLASS\[@\]\+/g)).toHaveLength(2);
    const base = readFileSync(path.join(ROOT, "deploy/cluster-base/install.sh"), "utf8");
    expect(base).not.toContain("AFK_PLATFORM_PRIORITY");
    for (const release of ["cert-manager", "cnpg", "barman-cloud", "external-secrets", "envoy-gateway"]) {
      const call = base.slice(base.indexOf(`release ${release} `)).split(/\n(?! )/)[0];
      expect(call, release).toMatch(/\$\{CLASS_[A-Z_]+\[@\]\+/);
    }
    expect(base.indexOf('manifest < "$DIR/priority-class.yaml"')).toBeLessThan(base.indexOf("release cert-manager "));
    expect(hub).not.toContain("platformPriority");
    for (const env of ["deploy/local/hub/hub.env", "deploy/copy/hub/hub.env"]) expect(readFileSync(path.join(ROOT, env), "utf8"), env).not.toContain("AFK_PLATFORM_PRIORITY");
  });

  it("puts the server, afk-pg and Zot in afk-platform, memory requested at its limit and CPU as given", () => {
    const docs = render("examples/azure/hub/values.yaml");
    const { server, zot, pg } = parts(docs);
    for (const spec of [server, zot, pg]) expect(spec.priorityClassName).toBe("afk-platform");
    expect(server.containers[0].resources).toEqual({ requests: { cpu: "250m", memory: "2Gi" }, limits: { memory: "2Gi" } });
    for (const c of zot.containers) sameMemory(c.resources);
    sameMemory(pg.resources);
    const backup = find(docs, "ObjectStore", "afk-backups");
    if (backup) sameMemory(backup.spec.instanceSidecarConfiguration.resources);
  });

  // afk-home's snapshot and drill jobs and the scheduled export (AFK-6991), so no session cuts a snapshot short.
  const jobs = ["afk-home-snapshot", "afk-home-restore-claim", "afk-home-restore-check", "afk-export"];
  const cronPods = (...set: string[]) => {
    const docs = render("examples/azure/hub/values.yaml", "server.homeSnapshots.enabled=true", "export.archiveKey=a", "export.signingKey=b", ...set);
    return jobs.map((n) => find(docs, "CronJob", n).spec.jobTemplate.spec.template.spec);
  };

  it("puts the hub's CronJobs in afk-platform, memory requested at its limit", () => {
    for (const spec of cronPods()) {
      expect(spec.priorityClassName).toBe("afk-platform");
      for (const c of [...(spec.initContainers ?? []), ...spec.containers]) sameMemory(c.resources);
    }
  });

  // CloudNativePG gives a pod a new class only when it makes the pod again (AFK-10893).
  it("marks afk-pg's Cluster with the restart postgres.restartedAt names, and none where it is empty", () => {
    const mark = (...set: string[]) => find(render("examples/azure/hub/values.yaml", ...set), "Cluster", "afk-pg").metadata.annotations?.["kubectl.kubernetes.io/restartedAt"];
    expect(mark()).toBe("2026-11-27T00:00:00Z");
    expect(mark("postgres.restartedAt=2026-12-01T09:00:00Z")).toBe("2026-12-01T09:00:00Z");
    expect(mark("postgres.restartedAt=")).toBeUndefined();
  });

  it("holds in the local sample, beside OpenBao's class, which the cluster-base bundle makes", () => {
    const { server, pg } = parts(render("deploy/local/hub/values.yaml"));
    expect(server.priorityClassName).toBe("afk-platform");
    expect(pg.priorityClassName).toBe("afk-platform");
    sameMemory(pg.resources);
    const openbao = parse(readFileSync(path.join(ROOT, "deploy/local/hub/openbao-values.yaml"), "utf8"));
    expect(openbao.server.priorityClassName).toBe("afk-platform");
    sameMemory(openbao.server.resources);
    const made = parse(readFileSync(path.join(ROOT, "deploy/cluster-base/priority-class.yaml"), "utf8"));
    expect([made.kind, made.metadata.name, made.value]).toEqual(["PriorityClass", "afk-platform", 1000000]);
    expect(readFileSync(path.join(ROOT, "deploy/cluster-base/install.sh"), "utf8")).toContain('manifest < "$DIR/priority-class.yaml"');
  });
});

// The local sample's Dex beside the hub's parts (AFK-10872): up.sh names the class.
describe.skipIf(!helm)("the local sample's Dex chart's priorityClassName (AFK-10872)", () => {
  const dex = (...set: string[]) => {
    const out = execFileSync("helm", ["template", "dex", path.join(ROOT, "deploy/local/dex"), "-n", "dex", ...set.flatMap((s) => ["--set", s])], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const docs = parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
    return docs.find((d) => d.kind === "Deployment" && d.metadata.name === "dex").spec.template.spec;
  };

  it("names afk-platform where it is given, and no class by default, as a full copy's Dex has none", () => {
    expect(dex("priorityClassName=afk-platform").priorityClassName).toBe("afk-platform");
    expect(dex().priorityClassName).toBeUndefined();
  });
});
