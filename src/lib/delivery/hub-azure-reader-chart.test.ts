import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

// Azure's reader in the hub chart (AFK-5537), where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");
const TENANT = "00000000-0000-0000-0000-00000000aaaa";
const CLIENT = "00000000-0000-0000-0000-00000000bbbb";
const SUB = "00000000-0000-0000-0000-00000000cccc";

const render = (...set: string[]) => {
  const out = execFileSync(
    "helm",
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
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
};

const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
const afk = (docs: any[]) => find(docs, "Deployment", "afk-hub").spec.template.spec.containers.find((c: any) => c.name === "afk");
const named = [`azureReader.tenantId=${TENANT}`, `azureReader.clientId=${CLIENT}`, `azureReader.subscriptionId=${SUB}`];

describe.skipIf(!helm)("Azure's reader in the hub chart (AFK-5537)", () => {
  it("makes no account and hands the server nothing where no reader is named", () => {
    const docs = render();
    expect(find(docs, "ServiceAccount", "afk-azure-reader")).toBeUndefined();
    expect(find(docs, "Role", "afk-azure-reader-minter")).toBeUndefined();
    expect(afk(docs).env.filter((e: any) => e.name.startsWith("AFK_AZURE_READER"))).toEqual([]);
  });

  it("makes an account no pod mounts, which afk-hub alone may create tokens for, and names the reader to the server", () => {
    const docs = render(...named);
    expect(find(docs, "ServiceAccount", "afk-azure-reader")).toMatchObject({ metadata: { namespace: "afk" }, automountServiceAccountToken: false });
    expect(find(docs, "Role", "afk-azure-reader-minter").rules).toEqual([{ apiGroups: [""], resources: ["serviceaccounts/token"], resourceNames: ["afk-azure-reader"], verbs: ["create"] }]);
    const binding = find(docs, "RoleBinding", "afk-azure-reader-minter");
    expect(binding.roleRef).toEqual({ apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: "afk-azure-reader-minter" });
    expect(binding.subjects).toEqual([{ kind: "ServiceAccount", name: "afk-hub", namespace: "afk" }]);
    // No pod in the chart runs as it.
    const pods = docs.flatMap((d) => [d.spec?.template?.spec, d.spec?.jobTemplate?.spec?.template?.spec].filter(Boolean));
    expect(pods.some((p: any) => p.serviceAccountName === "afk-azure-reader")).toBe(false);
    expect(afk(docs).env.filter((e: any) => e.name.startsWith("AFK_AZURE_READER"))).toEqual([
      { name: "AFK_AZURE_READER_TENANT_ID", value: TENANT },
      { name: "AFK_AZURE_READER_CLIENT_ID", value: CLIENT },
      { name: "AFK_AZURE_READER_SUBSCRIPTION_ID", value: SUB },
      { name: "AFK_AZURE_READER_ACCOUNT", value: "afk/afk-azure-reader" },
    ]);
  });

  it("refuses a client id without its tenant or subscription", () => {
    expect(() => render(`azureReader.clientId=${CLIENT}`, `azureReader.subscriptionId=${SUB}`)).toThrow(/azureReader.tenantId is required/);
    expect(() => render(`azureReader.clientId=${CLIENT}`, `azureReader.tenantId=${TENANT}`)).toThrow(/azureReader.subscriptionId is required/);
  });
});
