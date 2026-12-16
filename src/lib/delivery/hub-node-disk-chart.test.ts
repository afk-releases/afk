import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { helmTemplate } from "./helm-template.fixture";

// The hub node's disk and home volume in the hub chart (AFK-6436, AFK-4669), where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

const render = (...set: string[]) => {
  const out = helmTemplate(
    [
      "template",
      "afk-hub",
      path.join(ROOT, "deploy/hub/chart"),
      "-n",
      "afk",
      "-f",
      path.join(ROOT, "examples/azure/hub/values.yaml"),
      "--set",
      "shells.image.digest=sha256:aa",
      "--set-json",
      'shells.nodeSelector={"kubernetes.azure.com/agentpool":"system"}',
      ...set.flatMap((s) => ["--set", s]),
    ],
  );
  return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
};

const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
const server = (docs: any[]) => {
  const pod = find(docs, "Deployment", "afk-hub").spec.template.spec;
  return { pod, afk: pod.containers.find((c: any) => c.name === "afk") };
};

describe.skipIf(!helm)("the hub node's disk in the hub chart (AFK-6436)", () => {
  for (const [shape, set] of [
    ["one server on afk-home", []],
    ["two servers on a shared home", ["server.replicas=2", "server.sharedHome.mode=nfs"]],
  ] as [string, string[]][]) {
    it(`mounts an emptyDir nothing writes, off afk-home, and names it to the server, with ${shape}`, () => {
      const { pod, afk } = server(render(...set));
      expect(pod.volumes).toContainEqual({ name: "node-disk", emptyDir: { sizeLimit: "1Mi" } });
      expect(afk.volumeMounts).toContainEqual({ name: "node-disk", mountPath: "/node-disk", readOnly: true });
      // Off /data, which is afk-home's claim, so the statfs reads the node and not the claim.
      expect(afk.volumeMounts.find((m: any) => m.name === "home").mountPath).toBe("/data");
      expect(afk.env).toContainEqual({ name: "AFK_NODE_DISK_PATH", value: "/node-disk" });
      expect(afk.env).toContainEqual({ name: "NODE_NAME", valueFrom: { fieldRef: { fieldPath: "spec.nodeName" } } });
      // The home volume, read where it is mounted (AFK-4669).
      expect(afk.env).toContainEqual({ name: "AFK_HOME_DISK_PATH", value: "/data" });
    });
  }

  it("caps people's shell pods together on the node's disk alone, 8Gi by default (AFK-8997)", () => {
    expect(find(render(), "ResourceQuota", "shells").spec.hard).toEqual({ "limits.ephemeral-storage": "8Gi" });
    expect(find(render("shells.ephemeralStorage=6Gi"), "ResourceQuota", "shells").spec.hard["limits.ephemeral-storage"]).toBe("6Gi");
  });

  it("lets the hub's server read that quota by name, and no other, so its node-disk alert says how much is used (AFK-7952)", () => {
    const rules = find(render(), "Role", "afk-hub-shells").rules;
    expect(rules).toContainEqual({ apiGroups: [""], resources: ["resourcequotas"], resourceNames: ["shells"], verbs: ["get"] });
    expect(rules.filter((r: any) => r.resources.includes("resourcequotas"))).toHaveLength(1);
  });
});

describe.skipIf(!helm)("the git remote's upload-pack slots in the hub chart (AFK-8989)", () => {
  const env = (docs: any[]) => Object.fromEntries(server(docs).afk.env.map((e: any) => [e.name, e.value]));

  it("hands the server no count of its own unless the installation names one", () => {
    expect(env(render())).not.toHaveProperty("AFK_UPLOAD_PACKS");
    expect(env(render("server.uploadPacks=10")).AFK_UPLOAD_PACKS).toBe("10");
  });
});

describe.skipIf(!helm)("the sampled heap's reads in the hub chart (AFK-14333)", () => {
  const env = (docs: any[]) => Object.fromEntries(server(docs).afk.env.map((e: any) => [e.name, e.value]));

  it("hands the server no interval of its own unless the installation names one, 0 included", () => {
    expect(env(render())).not.toHaveProperty("AFK_HEAP_SAMPLED_HOURS");
    expect(env(render("server.heapSampledHours=2")).AFK_HEAP_SAMPLED_HOURS).toBe("2");
    expect(env(render("server.heapSampledHours=0")).AFK_HEAP_SAMPLED_HOURS).toBe("0");
  });
});
