import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

// What keeps a node move short (AFK-5764), where helm is on the machine.
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

describe.skipIf(!helm)("the hub chart through a node move (AFK-5764)", () => {
  const render = (values: string, ...set: string[]) => {
    const out = execFileSync(
      "helm",
      ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, values), ...set.flatMap((s) => ["--set", s])],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  };
  const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
  const door = (docs: any[]) => find(docs, "EnvoyProxy", "afk-hub-door").spec.provider?.kubernetes;

  it("holds every image the server's pod runs on each node the server may land on", () => {
    const docs = render("examples/azure/hub/values.yaml", "server.replicas=2");
    const server = find(docs, "Deployment", "afk-hub").spec.template.spec;
    const held = find(docs, "DaemonSet", "afk-hub-prepull").spec.template.spec;
    const images = new Set([...(server.initContainers ?? []), ...server.containers].map((c: any) => c.image));
    expect([...images]).toEqual([held.containers[0].image]);
    expect(held.containers[0].image).toMatch(/^zot\.[^/]+\/afk\/hub@sha256:[0-9a-f]{64}$/);
    // It lands where the server can, and nowhere a taint keeps the server from.
    expect(server.tolerations).toBeUndefined();
    expect(server.nodeSelector).toBeUndefined();
    expect(held.tolerations).toBeUndefined();
    expect(held.nodeSelector).toBeUndefined();
    expect(held.affinity).toBeUndefined();
    // A running container keeps the image from the kubelet's image GC, and holds nothing else.
    expect(held.containers).toHaveLength(1);
    expect(held.containers[0].command).toEqual(["sleep", "infinity"]);
    expect(held.containers[0].imagePullPolicy).toBe("IfNotPresent");
    expect(held.automountServiceAccountToken).toBe(false);
    expect(held.volumes).toBeUndefined();
    expect(held.containers[0].volumeMounts).toBeUndefined();
    expect(held.containers[0].securityContext).toMatchObject({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } });
    expect(held.priorityClassName).toBe("afk-platform");
  });

  it("holds nothing where an installation turns it off, or the hub is down", () => {
    expect(find(render("examples/azure/hub/values.yaml", "server.prePull=false"), "DaemonSet", "afk-hub-prepull")).toBeUndefined();
    expect(find(render("examples/azure/hub/values.yaml", "down=true"), "DaemonSet", "afk-hub-prepull")).toBeUndefined();
  });

  it("runs two door proxies with a budget that keeps one up through a drain", () => {
    // Both land in the one EnvoyProxy, beside its pod's class.
    expect(door(render("examples/azure/hub/values.yaml"))).toEqual({
      envoyDeployment: { replicas: 2, pod: { priorityClassName: "afk-platform" } },
      envoyPDB: { minAvailable: 1 },
    });
    // An installation's own EnvoyProxy keeps its service, and an EKS hub its NLB.
    const local = door(render("deploy/local/hub/values.yaml"));
    expect(local.envoyService.type).toBe("NodePort");
    expect(local.envoyDeployment.replicas).toBe(2);
    expect(local.envoyPDB).toEqual({ minAvailable: 1 });
    const aws = door(render("examples/aws/hub/values.yaml"));
    expect(aws.envoyService.loadBalancerClass).toBe("service.k8s.aws/nlb");
    expect(aws.envoyDeployment.replicas).toBe(2);
  });

  it("leaves Envoy Gateway's one proxy where an installation asks for one, and its own count where it names one", () => {
    expect(door(render("examples/azure/hub/values.yaml", "door.replicas=1"))).toEqual({ envoyDeployment: { pod: { priorityClassName: "afk-platform" } } });
    const own = door(render("examples/azure/hub/values.yaml", "door.envoyProxy.provider.type=Kubernetes", "door.envoyProxy.provider.kubernetes.envoyDeployment.replicas=3"));
    expect(own.envoyDeployment.replicas).toBe(3);
  });
});
