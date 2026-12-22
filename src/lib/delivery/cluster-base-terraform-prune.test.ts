import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { exactly, KUBECTL } from "./cluster-base-kubectl.fixture";
import { helmJob, parseInstallOutput, removalItem, removesPin } from "./helm";

/**
 * deploy/cluster-base/install.sh takes the terraform deliverer's Role and
 * RoleBinding out of a namespace hub.env's AFK_TERRAFORM_JOB_NAMESPACES no
 * longer names (AFK-6204). The real script runs against stand-ins for
 * kubectl, helm and curl, a kubectl that answers the deliverer's live Roles
 * and RoleBindings as the script's jsonpath prints them, and its can-i as
 * a cluster with its Roles exactly where hub.env names them.
 */
const ROOT = path.join(__dirname, "../../..");
const INSTALL = path.join(ROOT, "deploy/cluster-base/install.sh");

const dir = mkdtempSync(path.join(tmpdir(), "cluster-base-prune-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const stand = (name: string, body: string) => {
  writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}`);
  chmodSync(path.join(dir, name), 0o755);
};
stand("kubectl", KUBECTL);
stand("helm", "exit 0\n");
stand("curl", "for a; do :; done; v=${a#*/download/}; echo \"        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:${v%%/*}\"\n");
writeFileSync(path.join(dir, "issuers.yaml"), "# the installation's own issuers\n");
writeFileSync(path.join(dir, "yes"), exactly(["afk-terraform", "afk-gcp-infra"]));
writeFileSync(path.join(dir, "hub.env"), 'AFK_KUBE_CONTEXT=fixture\nAFK_CLUSTER_ISSUERS=issuers.yaml\nAFK_TERRAFORM_JOB_NAMESPACES="afk-terraform afk-gcp-infra"\n');

/** Both kinds in each namespace, as the jsonpath prints them. */
const live = (...namespaces: string[]) => namespaces.flatMap((ns) => [`Role/afk-deliver-terraform ${ns}`, `RoleBinding/afk-deliver-terraform ${ns}`]).join("\n") + "\n";

let runs = 0;
function install(mode: "diff" | "apply", env: Record<string, string>) {
  const log = path.join(dir, `calls-${++runs}`);
  writeFileSync(log, "");
  const r = spawnSync("bash", [INSTALL, dir], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_LOG: log, FAKE_YES: path.join(dir, "yes"), FAKE_LIVE: "", FAKE_FAIL: "", AFK_DELIVERY_MODE: mode, AFK_DELIVERY_ID: "hub-bundle@test", ...env },
  });
  return { ...r, calls: readFileSync(log, "utf8").split("\n").filter(Boolean) };
}
// A can-i the check asks (AFK-7826) names a delete too, and deletes nothing.
const deletes = (calls: string[]) => calls.filter((c) => / delete /.test(c) && !c.includes(" auth can-i "));

describe("hub-bundle's terraform deliverer outside its namespaces (AFK-6204)", () => {
  it("shows a removal for each Role and RoleBinding in a namespace hub.env no longer names, and none for a named one", () => {
    const r = install("diff", { FAKE_LIVE: live("afk-terraform", "afk-stg-infra", "afk-gcp-infra") });
    expect(r.status, r.stderr).toBe(0);
    const { removals } = parseInstallOutput(r.stdout);
    expect(removals).toEqual([
      { namespace: "afk-stg-infra", what: "Role/afk-deliver-terraform", why: "hub.env no longer names afk-stg-infra" },
      { namespace: "afk-stg-infra", what: "RoleBinding/afk-deliver-terraform", why: "hub.env no longer names afk-stg-infra" },
    ]);
    expect(removalItem(removals[0])).toEqual({
      adapter: "workload",
      what: "Role/afk-deliver-terraform",
      where: "afk-stg-infra",
      from: "running",
      to: null,
      destructive: true,
      detail: ["hub.env no longer names afk-stg-infra"],
    });
    expect(deletes(r.calls)).toEqual([]);
  });

  it("shows nothing to remove where every one is in a named namespace", () => {
    const r = install("diff", { FAKE_LIVE: live("afk-terraform", "afk-gcp-infra") });
    expect(r.status, r.stderr).toBe(0);
    expect(parseInstallOutput(r.stdout).removals).toEqual([]);
  });

  it("fails rather than read a failed lookup as nothing to remove", () => {
    expect(install("diff", { FAKE_FAIL: "1" }).status).not.toBe(0);
  });

  it("deletes on apply exactly what the judged delivery pinned", () => {
    const shown = parseInstallOutput(install("diff", { FAKE_LIVE: live("afk-stg-infra") }).stdout).removals;
    const r = install("apply", { FAKE_LIVE: live("afk-stg-infra", "afk-old"), AFK_DELIVERY_REMOVES: removesPin(shown) });
    expect(r.status, r.stderr).toBe(0);
    expect(deletes(r.calls)).toEqual([
      "--context fixture -n afk-stg-infra delete Role/afk-deliver-terraform --ignore-not-found",
      "--context fixture -n afk-stg-infra delete RoleBinding/afk-deliver-terraform --ignore-not-found",
    ]);
    expect(r.stderr).toMatch(/Role\/afk-deliver-terraform in afk-old: left/);
  });

  it("deletes nothing on an apply that pins no removals, as an older board's or a run by hand", () => {
    const r = install("apply", { FAKE_LIVE: live("afk-stg-infra") });
    expect(r.status, r.stderr).toBe(0);
    expect(deletes(r.calls)).toEqual([]);
    expect(r.calls.some((c) => c.includes("delete namespace"))).toBe(false);
  });

  it("hands a Job's apply the pinned removals, and nothing where none are pinned", () => {
    const env = (removes?: string) => {
      const job = helmJob({ name: "afk-deliver-x", job: { namespace: "afk-deliver-bundle", serviceAccount: "afk-deliver-bundle", like: "afk/afk/afk" }, like: { image: "hub" }, command: "true", target: "hub-bundle", version: "abc", deliveryId: "d", removes }) as {
        spec: { template: { spec: { containers: { env: { name: string; value: string }[] }[] } } };
      };
      return job.spec.template.spec.containers[0].env.filter((e) => e.name === "AFK_DELIVERY_REMOVES");
    };
    expect(env("afk-stg-infra Role/afk-deliver-terraform")).toEqual([{ name: "AFK_DELIVERY_REMOVES", value: "afk-stg-infra Role/afk-deliver-terraform" }]);
    expect(env()).toEqual([]);
  });
});

describe("a terraform job namespace (AFK-2703)", () => {
  it("enforces Pod Security's restricted profile, which the executor's and the throwaway's Jobs pass", () => {
    const role = readFileSync(path.join(ROOT, "deploy/cluster-base/terraform-deliverer-role.yaml"), "utf8");
    const ns = role.split(/^---$/m)[0];
    expect(ns).toMatch(/kind: Namespace/);
    expect(ns).toMatch(/^ {4}pod-security\.kubernetes\.io\/enforce: restricted$/m);
    expect(role).not.toMatch(/enforce: baseline/);
  });
});
