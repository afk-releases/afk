import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { parseInstallOutput } from "./helm";

/**
 * deploy/cluster-base/install.sh renders the soak's restarter on staging's
 * cluster (AFK-5517, terms AFK-7899 and AFK-7900) where hub.env says
 * AFK_STAGING_READER=true, and nowhere else; deploy/hub/deliverer-kubeconfig.sh
 * prints its kubeconfig; and deploy/cluster-base/staging-restarter-check.sh,
 * which install.sh's check mode runs after every delivery, an empty one
 * included (AFK-10839), prints every can-i answer. The real scripts run
 * against stand-ins for kubectl, helm and curl, and the test reads the bundle's manifests as a delivery's
 * change set does (`parseInstallOutput`).
 */
const ROOT = path.join(__dirname, "../../..");
const INSTALL = path.join(ROOT, "deploy/cluster-base/install.sh");

const dir = mkdtempSync(path.join(tmpdir(), "cluster-base-restarter-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const stand = (at: string, name: string, body: string) => {
  writeFileSync(path.join(at, name), `#!/usr/bin/env bash\n${body}`);
  chmodSync(path.join(at, name), 0o755);
};
stand(dir, "kubectl", "exit 0\n");
stand(dir, "helm", "exit 0\n");
stand(dir, "curl", "for a; do :; done; v=${a#*/download/}; echo \"        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:${v%%/*}\"\n");

let runs = 0;
function rendered(env: string) {
  const inst = path.join(dir, `hub-${++runs}`);
  mkdirSync(inst, { recursive: true });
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
const find = (docs: any[], kind: string, name: string, namespace?: string) =>
  docs.find((d) => d.kind === kind && d.metadata.name === name && (namespace === undefined || d.metadata.namespace === namespace));
const ofRestarter = (docs: any[]) => docs.filter((d) => /afk-stg-restarter/.test(d.metadata?.name ?? "") || d.metadata?.namespace === "afk-stg-restarter");

describe("stg-hub-bundle's restarter on staging's cluster (AFK-5517)", () => {
  it("is rendered only where hub.env asks for staging's identities", () => {
    expect(ofRestarter(rendered(""))).toEqual([]);
    expect(ofRestarter(rendered("AFK_STAGING_READER=true\n")).length).toBeGreaterThan(0);
  });

  it("may only get, list, watch and patch afk-hub's Deployment by name, in namespace afk alone: what rollout restart and rollout status call", () => {
    const docs = rendered("AFK_STAGING_READER=true\n");
    const role = find(docs, "Role", "afk-stg-restarter", "afk");
    expect(role.rules).toEqual([{ apiGroups: ["apps"], resources: ["deployments"], resourceNames: ["afk-hub"], verbs: ["get", "list", "watch", "patch"] }]);
    const binding = find(docs, "RoleBinding", "afk-stg-restarter", "afk");
    expect(binding.roleRef).toEqual({ apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: "afk-stg-restarter" });
    expect(binding.subjects).toEqual([{ kind: "ServiceAccount", name: "afk-stg-restarter", namespace: "afk-stg-restarter" }]);
    // Bound through that Role alone, and through nothing cluster-wide.
    expect(docs.filter((d) => /Binding$/.test(d.kind) && d.subjects?.some((s: any) => s.name === "afk-stg-restarter"))).toEqual([binding]);
    expect(ofRestarter(docs).filter((d) => /^Cluster/.test(d.kind))).toEqual([]);
  });

  it("holds one token Secret, its own, and mounts none into a pod", () => {
    const docs = rendered("AFK_STAGING_READER=true\n");
    expect(find(docs, "ServiceAccount", "afk-stg-restarter").automountServiceAccountToken).toBe(false);
    const secrets = docs.filter((d) => d.kind === "Secret" && d.metadata.namespace === "afk-stg-restarter");
    expect(secrets.map((s) => [s.metadata.name, s.type, s.metadata.annotations["kubernetes.io/service-account.name"]])).toEqual([
      ["afk-stg-restarter-token", "kubernetes.io/service-account-token", "afk-stg-restarter"],
    ]);
    expect(find(docs, "Namespace", "afk-stg-restarter").metadata.labels).toEqual({ "pod-security.kubernetes.io/enforce": "restricted" });
  });
});

describe("deploy/hub/deliverer-kubeconfig.sh stg-restarter", () => {
  const SH = path.join(ROOT, "deploy/hub/deliverer-kubeconfig.sh");
  const bin = path.join(dir, "bin-kubeconfig");
  mkdirSync(bin, { recursive: true });
  // A kubectl that knows one context, afk-stg, and the restarter's token Secret.
  stand(
    bin,
    "kubectl",
    `case "$*" in
  "config view -o jsonpath={.contexts[?(@.name==\\"afk-stg\\")].context.cluster}") echo cluster-stg ;;
  "config view -o jsonpath={.clusters[?(@.name==\\"cluster-stg\\")].cluster.server}") echo https://api.stg.example:443 ;;
  "--context afk-stg -n afk-stg-restarter get secret afk-stg-restarter-token -o jsonpath={.data.ca\\\\.crt}") echo Q0EK ;;
  "--context afk-stg -n afk-stg-restarter get secret afk-stg-restarter-token -o jsonpath={.data.token}") printf 'dG9rZW4tcg==' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
  );
  const hub = path.join(dir, "stg-hub");
  mkdirSync(hub, { recursive: true });
  writeFileSync(path.join(hub, "hub.env"), "AFK_KUBE_CONTEXT=afk-stg\n");

  it("prints one context, staging's, as the restarter with its token", () => {
    const r = spawnSync("bash", [SH, hub, "stg-restarter"], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("server: https://api.stg.example:443");
    expect(r.stdout).toContain("  - name: afk-stg-restarter\n    user:\n      token: token-r\n");
    expect(r.stdout).toContain("current-context: afk-stg");
  });
});

describe("deploy/cluster-base/staging-restarter-check.sh", () => {
  const SH = path.join(ROOT, "deploy/cluster-base/staging-restarter-check.sh");
  /** A kubectl answering can-i as the restarter's Role would, with `extra` granted beside it, and `denial` for the rest. */
  const run = (extra: string, denial = "no") => {
    const bin = mkdtempSync(path.join(dir, "bin-can-i-"));
    stand(
      bin,
      "kubectl",
      `args="$*"
[[ "$args" == "--context afk-stg auth can-i --as system:serviceaccount:afk-stg-restarter:afk-stg-restarter "* ]] || { echo "unexpected: $args" >&2; exit 1; }
q="\${args#*afk-stg-restarter:afk-stg-restarter }"
case "$q" in
  "get deployments.apps/afk-hub -n afk"|"patch deployments.apps/afk-hub -n afk") echo yes ;;
  "list deployments.apps/afk-hub -n afk"|"watch deployments.apps/afk-hub -n afk") echo yes ;;
  ${extra}) echo yes ;;
  *) echo "${denial}"; exit 1 ;;
esac
`,
    );
    return spawnSync("bash", [SH, "afk-stg"], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  };

  it("prints every answer and passes where the restarter holds its Role alone", () => {
    const r = run('"never asked"');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("  can-i patch deployments.apps/afk-hub -n afk: yes\n");
    expect(r.stdout).toContain("  can-i get secrets -n afk: no\n");
    expect(r.stdout).toContain("  can-i create pods --subresource=exec -n afk: no\n");
    expect(r.stdout.match(/^ {2}can-i /gm)!.length).toBeGreaterThan(30);
    expect(r.stdout).toContain("  can-i get pods -n afk: no\n");
    expect(r.stdout).toMatch(/✓ the soak's restarter: get, list, watch and patch afk-hub/);
  });

  it("reads AKS's denial, which carries Azure's reason after the no, as a no", () => {
    const r = run('"never asked"', "no - Azure does not have opinion for this user.");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("  can-i get secrets -n afk: no - Azure does not have opinion for this user.\n");
    expect(r.stdout).toMatch(/✓ the soak's restarter: get, list, watch and patch afk-hub/);
  });

  it("fails, naming each wrong answer, where the restarter holds more", () => {
    const r = run('"get secrets -n afk"|"list nodes"');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("✗ the soak's restarter: get secrets -n afk: yes, not no");
    expect(r.stderr).toContain("✗ the soak's restarter: list nodes: yes, not no");
  });

  it("fails where it can't patch afk-hub", () => {
    const bin = mkdtempSync(path.join(dir, "bin-can-i-none-"));
    stand(bin, "kubectl", "echo no; exit 1\n");
    const r = spawnSync("bash", [SH, "afk-stg"], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("patch deployments.apps/afk-hub -n afk: no, not yes");
  });
});
