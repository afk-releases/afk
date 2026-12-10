import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { wildcardSecretOf } from "../cells/coordinator";
import { helmTemplate } from "./helm-template.fixture";

// The hub chart's cells' wildcards (AFK-813, AFK-7716), where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

const render = (wildcards: unknown[]) => {
  const out = helmTemplate(
    [
      "template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk",
      "-f", path.join(ROOT, "examples/azure/hub/values.yaml"),
      "--set-json", `cells.wildcards=${JSON.stringify(wildcards)}`,
    ],
  );
  return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
};

const serverEnv = (docs: any[]): { name: string; value?: string }[] =>
  docs.find((d) => d.kind === "Deployment" && d.metadata.name === "afk-hub").spec.template.spec.containers[0].env;

describe.skipIf(!helm)("the hub chart's cells' wildcards (AFK-7716)", () => {
  it("issues a domain-only entry by its domain and tells the server it goes by domain, beside an entry by id", () => {
    const docs = render([
      { cellId: "5ed8472f", domain: "pinned.example.com" },
      { domain: "rehearsal.aws.example.com" },
    ]);
    const certs = docs.filter((d) => d.kind === "Certificate" && d.metadata.name.startsWith("cell-wildcard-"));
    expect(certs.map((c) => [c.metadata.name, c.spec.secretName, c.spec.dnsNames])).toEqual([
      ["cell-wildcard-5ed8472f", "cell-wildcard-5ed8472f", ["*.pinned.example.com"]],
      ["cell-wildcard-rehearsal-aws-example-com", "cell-wildcard-rehearsal-aws-example-com", ["*.rehearsal.aws.example.com"]],
    ]);
    expect(wildcardSecretOf("rehearsal.aws.example.com")).toBe("cell-wildcard-rehearsal-aws-example-com");
    const role = docs.find((d) => d.kind === "Role" && d.metadata.name === "afk-hub-cells");
    expect(role.rules.find((r: any) => r.resources.includes("secrets"))).toEqual({
      apiGroups: [""],
      resources: ["secrets"],
      verbs: ["get"],
      resourceNames: ["cell-wildcard-5ed8472f", "cell-wildcard-rehearsal-aws-example-com"],
    });
    expect(serverEnv(docs).find((e) => e.name === "AFK_CELL_WILDCARD_DOMAINS")?.value).toBe("rehearsal.aws.example.com");
  });

  it("names no domains to the server where every entry is by id, nor any Secret where there are none", () => {
    const byId = render([{ cellId: "5ed8472f", domain: "pinned.example.com" }]);
    expect(serverEnv(byId).some((e) => e.name === "AFK_CELL_WILDCARD_DOMAINS")).toBe(false);
    const none = render([]);
    expect(none.some((d) => d.kind === "Certificate" && d.metadata.name.startsWith("cell-wildcard-"))).toBe(false);
    expect(none.find((d) => d.kind === "Role" && d.metadata.name === "afk-hub-cells").rules.some((r: any) => r.resources.includes("secrets"))).toBe(false);
  });
});
