import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { parseInstallOutput } from "./helm";
import { helmTemplate } from "./helm-template.fixture";

/**
 * The deliverers' minter and their token Secrets (AFK-2443). The cluster-base
 * bundle (deploy/cluster-base/install.sh, run in diff mode against stand-ins)
 * and the hub chart (helm template) each give afk-hub a Role creating one
 * deliverer's token by name only where their switch says so, and drop the
 * long-lived token Secret only where theirs says so, removing one still on
 * the cluster through the judged change set.
 */
const ROOT = path.join(__dirname, "../../..");
const INSTALL = path.join(ROOT, "deploy/cluster-base/install.sh");

const dir = mkdtempSync(path.join(tmpdir(), "deliverer-minter-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const stand = (name: string, body: string) => {
  writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}`);
  chmodSync(path.join(dir, name), 0o755);
};
// kubectl answers that each deliverer's token Secret is still there.
stand("kubectl", 'case "$*" in *"get secret "*"-token --ignore-not-found -o name"*) echo "secret/x-token" ;; esac\nexit 0\n');
stand("helm", "exit 0\n");
stand("curl", "for a; do :; done; v=${a#*/download/}; echo \"        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:${v%%/*}\"\n");

let runs = 0;
function bundle(env: string): { docs: any[]; removals: { namespace: string; what: string }[]; status: number | null; stderr: string } {
  const inst = path.join(dir, `hub-${++runs}`);
  spawnSync("mkdir", ["-p", inst]);
  writeFileSync(path.join(inst, "issuers.yaml"), "# the installation's own issuers\n");
  writeFileSync(path.join(inst, "hub.env"), `AFK_KUBE_CONTEXT=fixture\nAFK_CLUSTER_ISSUERS=issuers.yaml\nAFK_CELL_DELIVERER=true\n${env}`);
  const r = spawnSync("bash", [INSTALL, inst], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, AFK_DELIVERY_MODE: "diff", AFK_DELIVERY_ID: "hub-bundle@test" },
  });
  if (r.status !== 0) return { docs: [], removals: [], status: r.status, stderr: r.stderr };
  const out = parseInstallOutput(r.stdout);
  return { docs: out.blocks.flatMap((b) => parseAllDocuments(b.stream).map((d) => d.toJS())).filter(Boolean), removals: out.removals, status: 0, stderr: r.stderr };
}
const DELIVERERS = ["afk-deliver-bundle", "afk-deliver-cell", "afk-deliver-terraform"];
const tokenSecrets = (docs: any[]) => docs.filter((d) => d.kind === "Secret" && d.type === "kubernetes.io/service-account-token").map((d) => d.metadata.name).sort();
const granting = (docs: any[], res: string) => docs.filter((d) => d.kind === "Role" && d.rules?.some((r: any) => r.resources?.includes(res)));

describe("the bundle's deliverers and their minter (AFK-2443)", () => {
  it("keeps every deliverer's token Secret and makes no minter where hub.env says nothing", () => {
    const { docs, removals, status, stderr } = bundle("");
    expect(status, stderr).toBe(0);
    expect(tokenSecrets(docs)).toEqual(DELIVERERS.map((d) => `${d}-token`));
    expect(granting(docs, "serviceaccounts/token").filter((r) => DELIVERERS.includes(r.metadata.namespace))).toEqual([]);
    expect(removals).toEqual([]);
  });

  it("lets afk-hub create a token for each deliverer alone, by name, and nothing else, where AFK_DELIVERERS_MINTED=true", () => {
    const { docs, status, stderr } = bundle("AFK_DELIVERERS_MINTED=true\n");
    expect(status, stderr).toBe(0);
    for (const sa of DELIVERERS) {
      const role = docs.find((d) => d.kind === "Role" && d.metadata.name === `${sa}-minter`);
      expect(role.metadata.namespace).toBe(sa);
      expect(role.rules).toEqual([{ apiGroups: [""], resources: ["serviceaccounts/token"], resourceNames: [sa], verbs: ["create"] }]);
      const binding = docs.find((d) => d.kind === "RoleBinding" && d.metadata.name === `${sa}-minter`);
      expect(binding.metadata.namespace).toBe(sa);
      expect(binding.roleRef).toEqual({ apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: `${sa}-minter` });
      expect(binding.subjects).toEqual([{ kind: "ServiceAccount", name: "afk-hub", namespace: "afk" }]);
    }
    // Nothing else afk-hub is bound to here, and the Secrets stay until the targets mint.
    expect(docs.filter((d) => /Binding$/.test(d.kind) && d.subjects?.some((s: any) => s.name === "afk-hub")).map((d) => d.metadata.name).sort()).toEqual(DELIVERERS.map((d) => `${d}-minter`));
    expect(tokenSecrets(docs)).toEqual(DELIVERERS.map((d) => `${d}-token`));
  });

  it("drops each deliverer's token Secret and removes the one still on the cluster, where AFK_DELIVERER_TOKENS=false", () => {
    const { docs, removals, status, stderr } = bundle("AFK_DELIVERERS_MINTED=true\nAFK_DELIVERER_TOKENS=false\n");
    expect(status, stderr).toBe(0);
    expect(tokenSecrets(docs)).toEqual([]);
    for (const sa of DELIVERERS) expect(docs.find((d) => d.kind === "ServiceAccount" && d.metadata.name === sa)).toBeTruthy();
    expect(removals.map((r) => `${r.namespace} ${r.what}`).sort()).toEqual(DELIVERERS.map((d) => `${d} Secret/${d}-token`));
  });

  it("refuses to drop the tokens where nothing mints them, and a switch that isn't true or false", () => {
    expect(bundle("AFK_DELIVERER_TOKENS=false\n").stderr).toMatch(/leaves the deliverers no token at all without AFK_DELIVERERS_MINTED=true/);
    expect(bundle("AFK_DELIVERERS_MINTED=true\nAFK_DELIVERER_TOKENS=no\n").stderr).toMatch(/AFK_DELIVERER_TOKENS is true or false, not no/);
  });
});

// The hub chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!helm)("the hub chart's deliverer and its minter (AFK-2443)", () => {
  const render = (...set: string[]) => {
    const args = ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, "examples/azure/hub/values.yaml"), "--set", "deliverer.namespace=afk-deliver-hub"];
    for (const s of set) args.push("--set", s);
    return parseAllDocuments(helmTemplate(args)).map((d) => d.toJS()).filter(Boolean) as any[];
  };
  const serverEnv = (docs: any[]) => docs.find((d) => d.kind === "Deployment" && d.metadata.name === "afk-hub").spec.template.spec.containers.find((c: any) => c.name === "afk").env as { name: string; value: string }[];

  it("keeps the token Secret and makes no minter by default, and names no context to the server", () => {
    const docs = render();
    expect(tokenSecrets(docs)).toEqual(["afk-deliver-hub-token"]);
    expect(granting(docs, "serviceaccounts/token")).toEqual([]);
    expect(serverEnv(docs).map((e) => e.name)).not.toContain("AFK_KUBE_CONTEXT");
  });

  it("lets afk-hub create afk-deliver-hub's token alone where deliverer.minted, and drops the Secret where deliverer.tokenSecret is off", () => {
    const docs = render("deliverer.minted=true", "deliverer.tokenSecret=false", "kubeContext=fixture-hub");
    expect(tokenSecrets(docs)).toEqual([]);
    const minter = granting(docs, "serviceaccounts/token");
    expect(minter.map((r) => [r.metadata.namespace, r.metadata.name])).toEqual([["afk-deliver-hub", "afk-deliver-hub-minter"]]);
    expect(minter[0].rules).toEqual([{ apiGroups: [""], resources: ["serviceaccounts/token"], resourceNames: ["afk-deliver-hub"], verbs: ["create"] }]);
    const binding = docs.find((d) => d.kind === "RoleBinding" && d.metadata.name === "afk-deliver-hub-minter");
    expect(binding.subjects).toEqual([{ kind: "ServiceAccount", name: "afk-hub", namespace: "afk" }]);
    expect(serverEnv(docs)).toContainEqual({ name: "AFK_KUBE_CONTEXT", value: "fixture-hub" });
  });
});
