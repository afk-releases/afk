import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { parseInstallOutput } from "./helm";

/**
 * deploy/cluster-base/install.sh renders the image mirror (AFK-2149) where
 * hub.env names AFK_IMAGE_MIRROR, first of all its manifests, and nowhere
 * else. The real script runs in diff mode against stand-ins for kubectl,
 * helm and curl, read as a delivery's change set reads it. What the policy
 * does to a pod was driven through a real 1.36 API server (envtest), with
 * the cases AFK-2149's record names.
 */
const ROOT = path.join(__dirname, "../../..");
const INSTALL = path.join(ROOT, "deploy/cluster-base/install.sh");
const MIRROR = "444455556666.dkr.ecr.eu-west-2.amazonaws.com";

const dir = mkdtempSync(path.join(tmpdir(), "cluster-base-mirror-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const HELM_LOG = path.join(dir, "helm.log");
for (const [name, body] of [["kubectl", "exit 0\n"], ["helm", `echo "$*" >> ${HELM_LOG}\n`], ["curl", "for a; do :; done; v=${a#*/download/}; echo \"        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:${v%%/*}\"\n"]]) {
  writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}`);
  chmodSync(path.join(dir, name), 0o755);
}

let runs = 0;
function install(env: string) {
  const inst = path.join(dir, `hub-${++runs}`);
  mkdirSync(inst, { recursive: true });
  writeFileSync(path.join(inst, "issuers.yaml"), "# the installation's own issuers\n");
  writeFileSync(path.join(inst, "hub.env"), `AFK_KUBE_CONTEXT=fixture\nAFK_CLUSTER_ISSUERS=issuers.yaml\n${env}`);
  return spawnSync("bash", [INSTALL, inst], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, AFK_DELIVERY_MODE: "diff", AFK_DELIVERY_ID: "hub-bundle@test" },
  });
}
const docsOf = (stdout: string) => parseInstallOutput(stdout).blocks.flatMap((b) => parseAllDocuments(b.stream).map((d) => d.toJS())).filter(Boolean) as any[];

describe("the hub bundle's image mirror (AFK-2149)", () => {
  it("is rendered only where hub.env names a mirror, ahead of every chart, for that host alone", () => {
    const none = install("");
    expect(none.status, none.stderr).toBe(0);
    expect(docsOf(none.stdout).some((d) => d.metadata?.name === "afk-image-mirror")).toBe(false);

    const r = install(`AFK_IMAGE_MIRROR=${MIRROR}\n`);
    expect(r.status, r.stderr).toBe(0);
    const docs = docsOf(r.stdout);
    const policy = docs.find((d) => d.kind === "MutatingAdmissionPolicy" && d.metadata.name === "afk-image-mirror");
    expect(docs.indexOf(policy)).toBeLessThan(docs.findIndex((d) => d.kind !== "PriorityClass" && d !== policy && d.kind !== "MutatingAdmissionPolicyBinding"));
    expect(docs.find((d) => d.kind === "MutatingAdmissionPolicyBinding").spec.policyName).toBe("afk-image-mirror");
    const text = JSON.stringify(policy);
    expect(text).not.toContain("{{mirror}}");
    expect(text.split(`${MIRROR}/`).length - 1).toBe(2);
    expect(policy.spec.failurePolicy).toBe("Fail");
    // A cell's clients' namespaces keep their own policies, which hold every image to the cell's Zot.
    expect(policy.spec.matchConstraints.namespaceSelector.matchExpressions).toEqual([{ key: "afk.dev-squad.com/client", operator: "DoesNotExist" }]);
  });

  it("names CloudNativePG's and its plugin's images through the mirror, which afk-pg's pods are rewritten to", () => {
    const helmCalls = () => {
      const lines = readFileSync(HELM_LOG, "utf8").split("\n");
      writeFileSync(HELM_LOG, "");
      return (chart: string) => lines.filter((l) => l.includes(" template ") && l.includes(` ${chart} `)).join("\n");
    };
    writeFileSync(HELM_LOG, "");
    expect(install("").status).toBe(0);
    const plain = helmCalls();
    expect(plain("cnpg/cloudnative-pg")).not.toContain("image.repository=");
    expect(plain("cnpg/plugin-barman-cloud")).not.toContain("sidecarImage.registry=");

    expect(install(`AFK_IMAGE_MIRROR=${MIRROR}\n`).status).toBe(0);
    const mirrored = helmCalls();
    expect(mirrored("cnpg/cloudnative-pg")).toContain(`--set image.repository=${MIRROR}/github/cloudnative-pg/cloudnative-pg`);
    expect(mirrored("cnpg/plugin-barman-cloud")).toContain(`--set image.registry=${MIRROR}/github --set sidecarImage.registry=${MIRROR}/github`);
  });

  it("refuses a mirror that isn't a registry host", () => {
    const r = install("AFK_IMAGE_MIRROR='x/y'\n");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("AFK_IMAGE_MIRROR is a registry host");
  });
});
