import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { helmTemplate } from "./helm-template.fixture";

// The hub chart's Role for read_hub_log (AFK-4064), where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

const render = () => {
  const out = helmTemplate(["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, "examples/azure/hub/values.yaml")]);
  return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
};

describe.skipIf(!helm)("the hub chart's log Role (AFK-4064)", () => {
  it("lets the server get its own namespace's pods' logs, and nothing more", () => {
    const docs = render();
    const role = docs.find((d) => d.kind === "Role" && d.metadata.name === "afk-hub-logs");
    expect(role.metadata.namespace).toBeUndefined();
    expect(role.rules).toEqual([{ apiGroups: [""], resources: ["pods/log"], verbs: ["get"] }]);
    const binding = docs.find((d) => d.kind === "RoleBinding" && d.metadata.name === "afk-hub-logs");
    expect(binding.roleRef).toEqual({ apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: "afk-hub-logs" });
    expect(binding.subjects).toEqual([{ kind: "ServiceAccount", name: "afk-hub", namespace: "afk" }]);
  });

  it("lets the server get a pod in its own namespace, and never list or watch one (AFK-6322)", () => {
    const docs = render();
    const role = docs.find((d) => d.kind === "Role" && d.metadata.name === "afk-hub-pod");
    expect(role.metadata.namespace).toBeUndefined();
    expect(role.rules).toEqual([{ apiGroups: [""], resources: ["pods"], verbs: ["get"] }]);
    const binding = docs.find((d) => d.kind === "RoleBinding" && d.metadata.name === "afk-hub-pod");
    expect(binding.roleRef).toEqual({ apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: "afk-hub-pod" });
    expect(binding.subjects).toEqual([{ kind: "ServiceAccount", name: "afk-hub", namespace: "afk" }]);
  });

  it("gives the server's account no other right on pods in its namespace", () => {
    const docs = render();
    const bound = new Set(
      docs
        .filter((d) => d.kind === "RoleBinding" && !d.metadata.namespace && d.subjects.some((s: any) => s.kind === "ServiceAccount" && s.name === "afk-hub"))
        .map((d) => d.roleRef.name),
    );
    const ownRoles = docs.filter((d) => d.kind === "Role" && !d.metadata.namespace && bound.has(d.metadata.name));
    expect(ownRoles.length).toBeGreaterThan(1);
    const onPods = ownRoles.flatMap((r) => r.rules.filter((rule: any) => rule.resources.some((x: string) => x.startsWith("pods"))));
    expect(onPods).toEqual([
      { apiGroups: [""], resources: ["pods/log"], verbs: ["get"] },
      { apiGroups: [""], resources: ["pods"], verbs: ["get"] },
    ]);
  });
});
