import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { parseInstallOutput } from "./helm";

/**
 * deploy/cluster-base/install.sh grants the hub's deliverer get on
 * persistentvolumes (AFK-7984), so a `hub` delivery's change set reads each
 * dropped claim's reclaim policy (droppedClaims). The real script runs in
 * diff mode against stand-ins for kubectl, helm and curl, and the test reads
 * its manifests as a delivery's change set does (`parseInstallOutput`).
 */
const ROOT = path.join(__dirname, "../../..");
const INSTALL = path.join(ROOT, "deploy/cluster-base/install.sh");

const dir = mkdtempSync(path.join(tmpdir(), "cluster-base-volumes-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const stand = (name: string, body: string) => {
  writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}`);
  chmodSync(path.join(dir, name), 0o755);
};
stand("kubectl", "exit 0\n");
stand("helm", "exit 0\n");
stand("curl", "for a; do :; done; v=${a#*/download/}; echo \"        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:${v%%/*}\"\n");

function rendered() {
  const inst = path.join(dir, "hub");
  spawnSync("mkdir", ["-p", inst], { cwd: dir });
  writeFileSync(path.join(inst, "issuers.yaml"), "# the installation's own issuers\n");
  writeFileSync(path.join(inst, "hub.env"), "AFK_KUBE_CONTEXT=fixture\nAFK_CLUSTER_ISSUERS=issuers.yaml\n");
  const r = spawnSync("bash", [INSTALL, inst], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, AFK_DELIVERY_MODE: "diff", AFK_DELIVERY_ID: "hub-bundle@test" },
  });
  expect(r.status, r.stderr).toBe(0);
  return parseInstallOutput(r.stdout).blocks.flatMap((b) => parseAllDocuments(b.stream).map((d) => d.toJS())).filter(Boolean) as any[];
}

describe("the hub's deliverer reads persistent volumes through the bundle (AFK-7984)", () => {
  const docs = rendered();
  const find = (kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);

  it("may only get persistentvolumes, and get and list volumeattachments (AFK-9571): no watch or write, and nothing else", () => {
    expect(find("ClusterRole", "afk-deliver-hub-volumes").rules).toEqual([
      { apiGroups: [""], resources: ["persistentvolumes"], verbs: ["get"] },
      { apiGroups: ["storage.k8s.io"], resources: ["volumeattachments"], verbs: ["get", "list"] },
    ]);
  });

  it("binds that role to afk-deliver-hub alone", () => {
    const binding = find("ClusterRoleBinding", "afk-deliver-hub-volumes");
    expect(binding.roleRef).toEqual({ apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "afk-deliver-hub-volumes" });
    expect(binding.subjects).toEqual([{ kind: "ServiceAccount", name: "afk-deliver-hub", namespace: "afk-deliver-hub" }]);
  });
});
