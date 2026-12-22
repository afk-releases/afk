import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { parseInstallOutput } from "./helm";

/**
 * deploy/cluster-base/install.sh renders staging's read-only identity
 * (AFK-7223) where hub.env says AFK_STAGING_READER=true, and nowhere else.
 * The real script runs in diff mode against stand-ins for kubectl, helm and
 * curl, and the test reads its manifests as a delivery's change set does
 * (`parseInstallOutput`): the bundle as it was rendered.
 */
const ROOT = path.join(__dirname, "../../..");
const INSTALL = path.join(ROOT, "deploy/cluster-base/install.sh");

const dir = mkdtempSync(path.join(tmpdir(), "cluster-base-reader-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const stand = (name: string, body: string) => {
  writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}`);
  chmodSync(path.join(dir, name), 0o755);
};
stand("kubectl", "exit 0\n");
stand("helm", "exit 0\n");
stand("curl", "for a; do :; done; v=${a#*/download/}; echo \"        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:${v%%/*}\"\n");
writeFileSync(path.join(dir, "issuers.yaml"), "# the installation's own issuers\n");

let runs = 0;
function rendered(env: string) {
  const inst = path.join(dir, `hub-${++runs}`);
  spawnSync("mkdir", ["-p", inst], { cwd: dir });
  writeFileSync(path.join(inst, "issuers.yaml"), "# the installation's own issuers\n");
  writeFileSync(path.join(inst, "hub.env"), `AFK_KUBE_CONTEXT=fixture\nAFK_CLUSTER_ISSUERS=issuers.yaml\n${env}`);
  const r = spawnSync("bash", [INSTALL, inst], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, AFK_DELIVERY_MODE: "diff", AFK_DELIVERY_ID: "stg-hub-bundle@test" },
  });
  expect(r.status, r.stderr).toBe(0);
  return parseInstallOutput(r.stdout).blocks.flatMap((b) => parseAllDocuments(b.stream).map((d) => d.toJS())).filter(Boolean) as any[];
}
const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
const ofReader = (docs: any[]) => docs.filter((d) => /afk-stg-reader/.test(d.metadata?.name ?? "") || d.metadata?.namespace === "afk-stg-reader");

describe("stg-hub-bundle's read-only identity on staging's cluster (AFK-7223)", () => {
  it("is rendered only where hub.env asks for it", () => {
    expect(ofReader(rendered(""))).toEqual([]);
    expect(ofReader(rendered("AFK_STAGING_READER=true\n")).length).toBeGreaterThan(0);
  });

  it("may only get, list and watch, on kinds each named, never Secrets, ConfigMaps or a subresource that reaches a pod or a node", () => {
    const docs = rendered("AFK_STAGING_READER=true\n");
    const role = find(docs, "ClusterRole", "afk-stg-reader");
    const granted = role.rules.flatMap((r: any) => r.resources.map((res: string) => `${r.apiGroups.join(",") || "core"}/${res}`));
    for (const r of role.rules) {
      expect(r.verbs).toEqual(["get", "list", "watch"]);
      expect(r.apiGroups).not.toContain("*");
      expect(r.resources).not.toContain("*");
      expect(r.resourceNames).toBeUndefined();
    }
    expect(role.aggregationRule).toBeUndefined();
    for (const kind of ["core/pods", "core/pods/log", "core/events", "core/nodes", "core/namespaces", "events.k8s.io/events", "apps/deployments", "batch/jobs"]) expect(granted).toContain(kind);
    for (const res of ["secrets", "configmaps", "pods/exec", "pods/attach", "pods/portforward", "pods/proxy", "services/proxy", "nodes/proxy", "serviceaccounts/token"]) {
      expect(granted.filter((g: string) => g.endsWith(`/${res}`))).toEqual([]);
    }
    // Bound to the reader alone, through this role alone: never an aggregated one such as view.
    const binding = find(docs, "ClusterRoleBinding", "afk-stg-reader");
    expect(binding.roleRef).toEqual({ apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "afk-stg-reader" });
    expect(binding.subjects).toEqual([{ kind: "ServiceAccount", name: "afk-stg-reader", namespace: "afk-stg-reader" }]);
    expect(docs.filter((d) => /Binding$/.test(d.kind) && d.subjects?.some((s: any) => s.name === "afk-stg-reader"))).toHaveLength(1);
  });

  it("holds no long-lived token of the reader's, and its minter may only create the reader's tokens", () => {
    const docs = rendered("AFK_STAGING_READER=true\n");
    expect(find(docs, "ServiceAccount", "afk-stg-reader").automountServiceAccountToken).toBe(false);
    const secrets = docs.filter((d) => d.kind === "Secret" && d.metadata.namespace === "afk-stg-reader");
    expect(secrets.map((s) => s.metadata.annotations["kubernetes.io/service-account.name"])).toEqual(["afk-stg-reader-minter"]);
    expect(find(docs, "Role", "afk-stg-reader-minter").rules).toEqual([{ apiGroups: [""], resources: ["serviceaccounts/token"], resourceNames: ["afk-stg-reader"], verbs: ["create"] }]);
    expect(find(docs, "RoleBinding", "afk-stg-reader-minter").subjects).toEqual([{ kind: "ServiceAccount", name: "afk-stg-reader-minter", namespace: "afk-stg-reader" }]);
    expect(docs.filter((d) => /^Cluster/.test(d.kind) && /minter/.test(d.metadata.name))).toEqual([]);
    expect(find(docs, "Namespace", "afk-stg-reader").metadata.labels).toEqual({ "pod-security.kubernetes.io/enforce": "restricted" });
  });
});
