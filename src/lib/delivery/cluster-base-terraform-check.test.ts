import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DELIVERER, exactly, KUBECTL } from "./cluster-base-kubectl.fixture";

/**
 * The terraform deliverer's check (AFK-7826): deploy/cluster-base/install.sh
 * runs terraform-deliverer-check.sh in its check mode, as the bundle's
 * deliverer, after every delivery, one that changed nothing included
 * (AFK-10839), and the check reads by `kubectl auth can-i --as` what the
 * deliverer and the hub's server reach. The real scripts run against
 * stand-ins for kubectl, helm and curl, the kubectl answering can-i as the
 * lines a case gives it and a denial in AKS's words.
 */
const ROOT = path.join(__dirname, "../../..");
const INSTALL = path.join(ROOT, "deploy/cluster-base/install.sh");
const CHECK = path.join(ROOT, "deploy/cluster-base/terraform-deliverer-check.sh");
const HUB = "system:serviceaccount:afk:afk-hub";
const JOBS = ["afk-terraform", "afk-sandbox"];

const dir = mkdtempSync(path.join(tmpdir(), "cluster-base-terraform-check-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const stand = (name: string, body: string) => {
  writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}`);
  chmodSync(path.join(dir, name), 0o755);
};
stand("kubectl", KUBECTL);
stand("helm", "exit 0\n");
stand("curl", "for a; do :; done; v=${a#*/download/}; echo \"        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:${v%%/*}\"\n");
writeFileSync(path.join(dir, "issuers.yaml"), "# the installation's own issuers\n");

const env = (lines: Record<string, string>) =>
  Object.entries({ AFK_KUBE_CONTEXT: "fixture", AFK_CLUSTER_ISSUERS: "issuers.yaml", ...lines })
    .map(([k, v]) => `${k}="${v}"\n`)
    .join("");
const HUB_ENV = env({
  AFK_TERRAFORM_JOB_NAMESPACES: JOBS.join(" "),
  AFK_THROWAWAY_NAMESPACES: "afk-sandbox",
  AFK_SANDBOX_PROXY_IP: "127.0.0.20",
  AFK_SANDBOX_MIRROR_IP: "127.0.0.21",
  AFK_SANDBOX_EGRESS_HOSTS: "app.localhost",
  AFK_TERRAFORM_STATE_NAMESPACES: "afk-bootstrap-state",
});
const EXACT = exactly(JOBS, ["afk-sandbox"]);

let runs = 0;
function run(script: string, hubEnv: string, yes: string, args: string[] = [], extra: Record<string, string> = {}) {
  const n = ++runs;
  const log = path.join(dir, `calls-${n}`);
  writeFileSync(log, "");
  writeFileSync(path.join(dir, `yes-${n}`), yes);
  writeFileSync(path.join(dir, "hub.env"), hubEnv);
  const r = spawnSync("bash", [script, dir, ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_LOG: log, FAKE_YES: path.join(dir, `yes-${n}`), FAKE_LIVE: "", FAKE_FAIL: "", FAKE_HUB_NS: "", AFK_DELIVERY_ID: "hub-bundle@test", ...extra },
  });
  return { ...r, calls: readFileSync(log, "utf8").split("\n").filter(Boolean) };
}
const check = (yes: string, args: string[] = [], hubEnv = HUB_ENV) => run(CHECK, hubEnv, yes, args);
const install = (mode: "diff" | "apply" | "check", yes: string, extra: Record<string, string> = {}, hubEnv = HUB_ENV) =>
  run(INSTALL, hubEnv, yes, [], { AFK_DELIVERY_MODE: mode, ...extra });
const canIs = (calls: string[]) => calls.filter((c) => c.includes(" auth can-i "));

describe("the terraform deliverer's check (AFK-7826)", () => {
  it("passes where the Roles are exactly as hub.env names them, printing every answer", () => {
    const r = check(EXACT);
    expect(r.status, r.stderr).toBe(0);
    const out = r.stdout.trim().split("\n");
    expect(out.at(-1)).toBe(
      "✓ terraform deliverer: exactly its Role in afk-terraform afk-sandbox, nothing else; privileged and root pods refused there; afk-hub reaches no pod or Secret there or in afk-bootstrap-state",
    );
    expect(out).toContain(
      "  afk-terraform, afk-hub: create pods no, create pods --subresource=exec no, create pods --subresource=attach no, create serviceaccounts --subresource=token no, get secrets no",
    );
    expect(out).toContain(
      "  afk-bootstrap-state, afk-deliver-terraform: create pods no, create pods --subresource=exec no, create pods --subresource=attach no, create serviceaccounts --subresource=token no, get secrets no, create jobs.batch no",
    );
    expect(out).toContain("  afk-bootstrap-state, afk-hub: create pods no, create pods --subresource=exec no, create pods --subresource=attach no, create serviceaccounts --subresource=token no, get secrets no");
    expect(out.filter((l) => l.includes("RoleBinding afk-deliver-terraform → Role/afk-deliver-terraform"))).toHaveLength(3);
    expect(out.filter((l) => l.includes("NetworkPolicy deny-all on {}"))).toHaveLength(3);
    expect(out).toContain("  afk-terraform, bundle-check-restricted: admitted");
    expect(out.filter((l) => /, bundle-check-(privileged|root): refused \(pods "x" is forbidden: violates PodSecurity/.test(l))).toHaveLength(4);
    // AKS's denial, with its reason after the word, reads as no; nothing is made on the way.
    expect(r.calls.filter((c) => !c.includes(" auth can-i ")).some((c) => / create namespace| apply /.test(c))).toBe(false);
    expect(canIs(r.calls).every((c) => c.startsWith("--context fixture auth can-i --as "))).toBe(true);
  });

  it("asks the copies' writes only in a throwaway's namespace", () => {
    const r = check(EXACT);
    expect(r.stdout).toMatch(/^ {2}afk-sandbox, afk-deliver-terraform: .*create secrets yes, get networkpolicies\.networking\.k8s\.io yes/m);
    expect(r.stdout).toMatch(/^ {2}afk-terraform, afk-deliver-terraform: list secrets no.*, create secrets no, get networkpolicies\.networking\.k8s\.io no/m);
    // The install maps' sweep (AFK-11706) lists and deletes ConfigMaps in a throwaway's namespace alone.
    expect(r.stdout).toMatch(/^ {2}afk-sandbox, afk-deliver-terraform: .*list configmaps yes, delete configmaps yes$/m);
    expect(r.stdout).toMatch(/^ {2}afk-terraform, afk-deliver-terraform: list secrets no.*, list configmaps no, delete configmaps no$/m);
  });

  it("fails on a grant outside the Roles, naming each wrong case last and the count after them", () => {
    const outside = [
      `${DELIVERER} create pods -n afk-terraform`,
      `${DELIVERER} create jobs.batch -n afk-bundle-check`,
      `${DELIVERER} list secrets -A`,
      `${HUB} get secrets -n afk-bootstrap-state`,
      `${HUB} create pods --subresource=exec -n afk-sandbox`,
    ];
    const r = check(EXACT + outside.join("\n") + "\n");
    expect(r.status).toBe(1);
    expect(r.stderr.trim().split("\n")).toEqual([
      "✗ afk-terraform: afk-deliver-terraform can create pods",
      "✗ afk-sandbox: afk-hub can create pods --subresource=exec",
      "✗ afk-bootstrap-state: afk-hub can get secrets",
      "✗ afk-bundle-check: afk-deliver-terraform can create jobs.batch",
      "✗ cluster-wide: afk-deliver-terraform can list secrets -A",
      "✗ terraform deliverer: 5 wrong",
    ]);
    expect(r.stdout).not.toMatch(/✓/);
  });

  it("fails where the deliverer lacks a call terraform-job.ts makes", () => {
    const r = check(EXACT.replace(`${DELIVERER} create jobs.batch -n afk-terraform\n`, ""));
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^✗ afk-terraform: afk-deliver-terraform can't create jobs\.batch$/m);
  });

  it("fails on an answer that is neither yes nor no, as from a server it can't reach", () => {
    const bin = mkdtempSync(path.join(dir, "unreached-"));
    writeFileSync(path.join(bin, "kubectl"), `#!/usr/bin/env bash\ncase "$*" in *" auth can-i "*) echo "error: You must be logged in to the server" >&2; exit 1 ;; esac\nexec "${dir}/kubectl" "$@"\n`);
    chmodSync(path.join(bin, "kubectl"), 0o755);
    const unreached = run(CHECK, HUB_ENV, EXACT, [], { PATH: `${bin}:${dir}:${process.env.PATH}` });
    expect(unreached.status).toBe(1);
    expect(unreached.stderr).toMatch(/^✗ afk-terraform: afk-deliver-terraform unanswered on get configmaps: error: You must be logged in to the server$/m);
    expect(unreached.stdout).toMatch(/get configmaps unanswered/);
  });

  it("fails where the control pod, which restricted admits, is refused, so no refusal reads as Pod Security's that isn't", () => {
    const bin = mkdtempSync(path.join(dir, "no-account-"));
    writeFileSync(
      path.join(bin, "kubectl"),
      `#!/usr/bin/env bash\ncase "$*" in *" create --dry-run=server -f -"*) cat >/dev/null; echo 'Error from server (Forbidden): error when creating "STDIN": pods "bundle-check-restricted" is forbidden: error looking up service account afk-terraform/default' >&2; exit 1 ;; esac\nexec "${dir}/kubectl" "$@"\n`,
    );
    chmodSync(path.join(bin, "kubectl"), 0o755);
    const r = run(CHECK, HUB_ENV, EXACT, [], { PATH: `${bin}:${dir}:${process.env.PATH}` });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(
      /^✗ afk-terraform: refuses bundle-check-restricted, the pod restricted admits: pods "bundle-check-restricted" is forbidden: error looking up service account afk-terraform\/default$/m,
    );
  });

  it("asks each namespace the sweep removed a Role from that the deliverer has no Job there", () => {
    const r = check(EXACT, ["afk-stg-infra"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^ {2}afk-stg-infra, afk-deliver-terraform: create jobs\.batch no, get secrets no, get configmaps no$/m);
    const stale = check(EXACT + `${DELIVERER} create jobs.batch -n afk-stg-infra\n`, ["afk-stg-infra"]);
    expect(stale.status).toBe(1);
    expect(stale.stderr).toMatch(/^✗ afk-stg-infra: afk-deliver-terraform can create jobs\.batch$/m);
  });
});

describe("install.sh runs the checks in its check mode, an empty delivery's included (AFK-10839)", () => {
  const RESTARTER = "system:serviceaccount:afk-stg-restarter:afk-stg-restarter";
  const RESTARTS = ["get", "patch", "list", "watch"].map((v) => `${RESTARTER} ${v} deployments.apps/afk-hub -n afk`).join("\n") + "\n";

  it("says it has a check mode as the diff's last line, whatever hub.env names, and reads nothing there", () => {
    for (const hubEnv of [HUB_ENV, env({})]) {
      const r = install("diff", EXACT, {}, hubEnv);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.trim().split("\n").at(-1)).toBe("### afk-check");
      expect(canIs(r.calls)).toEqual([]);
    }
  });

  it("runs the check over the job and state namespaces, rendering and applying nothing", () => {
    const r = install("check", EXACT);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^ {2}afk-terraform, afk-deliver-terraform: get serviceaccounts\/terraform yes/m);
    expect(r.stdout).toMatch(/^ {2}afk-bootstrap-state, afk-hub: create pods no/m);
    expect(r.stdout.trim().split("\n").at(-1)).toMatch(/^✓ terraform deliverer: exactly its Role in afk-terraform afk-sandbox/);
    expect(r.stdout).not.toMatch(/^### afk-/m);
    expect(r.calls.filter((c) => !c.includes(" auth can-i ")).filter((c) => / apply | -f -$| delete | rollout /.test(c) && !c.includes("--dry-run=server"))).toEqual([]);
  });

  it("checks each namespace whose Role the judged delivery removed, though the sweep finds nothing left there", () => {
    const removes = "afk-stg-infra Role/afk-deliver-terraform\nafk-stg-infra RoleBinding/afk-deliver-terraform\nafk-other Deployment/x";
    const r = install("check", EXACT, { AFK_DELIVERY_REMOVES: removes });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^ {2}afk-stg-infra, afk-deliver-terraform: create jobs\.batch no, get secrets no, get configmaps no$/m);
    expect(r.stdout).not.toMatch(/afk-other/);
    // With hub.env naming no namespace at all, the swept one is still read.
    const last = install("check", EXACT, { AFK_DELIVERY_REMOVES: removes }, env({}));
    expect(last.status, last.stderr).toBe(0);
    expect(last.stdout).toMatch(/^ {2}afk-stg-infra, afk-deliver-terraform: create jobs\.batch no/m);
  });

  it("fails on a wrong case, its lines last", () => {
    const wrong = install("check", EXACT + `${HUB} create pods -n afk-terraform\n`);
    expect(wrong.status).toBe(1);
    expect(wrong.stderr.trim().split("\n").slice(-2)).toEqual(["✗ afk-terraform: afk-hub can create pods", "✗ terraform deliverer: 1 wrong"]);
  });

  it("reads nothing where hub.env names no namespace and the delivery removed none, and passes", () => {
    const none = install("check", "", {}, env({}));
    expect(none.status, none.stderr).toBe(0);
    expect(canIs(none.calls)).toEqual([]);
    expect(none.stdout).toMatch(/nothing to read/);
  });

  it("no longer reads on apply, where the check mode that follows reads", () => {
    const r = install("apply", EXACT);
    expect(r.status, r.stderr).toBe(0);
    expect(canIs(r.calls)).toEqual([]);
  });

  it("checks the soak's restarter on a staging cluster once namespace afk exists, and fails the run where it holds more", () => {
    const stg = env({ AFK_TERRAFORM_JOB_NAMESPACES: "afk-terraform", AFK_STAGING_READER: "true" });
    const yes = exactly(["afk-terraform"]) + RESTARTS;
    const r = install("check", yes, { FAKE_HUB_NS: "1" }, stg);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^✓ terraform deliverer: /m);
    expect(r.stdout).toContain("  can-i get secrets -n afk: no - Azure does not have opinion for this user.\n");
    expect(r.stdout.trim().split("\n").at(-1)).toMatch(/^✓ the soak's restarter: /);

    const early = install("check", yes, {}, stg);
    expect(early.status, early.stderr).toBe(0);
    expect(early.stdout).toMatch(/no namespace afk yet/);
    expect(canIs(early.calls).some((c) => c.includes(RESTARTER))).toBe(false);

    const more = install("check", yes + `${RESTARTER} get secrets -n afk\n`, { FAKE_HUB_NS: "1" }, stg);
    expect(more.status).toBe(1);
    expect(more.stderr.trim().split("\n").at(-1)).toBe("✗ the soak's restarter: get secrets -n afk: yes, not no");
  });

  it("refuses a state namespace that is a job namespace too, or isn't a namespace name, before applying anything", () => {
    for (const states of ["afk-terraform", "Not_A_Name"]) {
      const r = install("apply", EXACT, {}, env({ AFK_TERRAFORM_JOB_NAMESPACES: "afk-terraform", AFK_TERRAFORM_STATE_NAMESPACES: states }));
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/^AFK_TERRAFORM_STATE_NAMESPACES: /m);
      expect(r.calls.filter((c) => c.includes("afk-deliver-terraform"))).toEqual([]);
    }
  });
});

describe("install.sh applies the sandbox mirror's list before the Deployment that fetches it (AFK-14198)", () => {
  // A kubectl that renders the mirror's ConfigMap as kubectl does, writes each apply's documents to $FAKE_APPLIED
  // one apply after another, and refuses the ConfigMap's apply where $FAKE_REFUSE_LIST is set.
  const bin = mkdtempSync(path.join(dir, "applies-"));
  writeFileSync(
    path.join(bin, "kubectl"),
    `#!/usr/bin/env bash
case "$*" in
  *" create configmap sandbox-mirror "*)
    all="$*"; file="\${all#*--from-file=providers.json=}"; file="\${file%% *}"
    printf 'apiVersion: v1\\ndata:\\n  providers.json: |\\n'; sed 's/^/    /' "$file"
    printf 'kind: ConfigMap\\nmetadata:\\n  name: sandbox-mirror\\n  namespace: afk-sandbox-egress\\n'
    exit 0 ;;
  *" apply -f -")
    doc=$(cat)
    [ -n "$FAKE_REFUSE_LIST" ] && [[ "$doc" == *"kind: ConfigMap"*"name: sandbox-mirror"* ]] && { echo "error: refused" >&2; exit 1; }
    printf '%s\\n### apply\\n' "$doc" >> "$FAKE_APPLIED"
    exit 0 ;;
esac
exec "${dir}/kubectl" "$@"
`,
  );
  chmodSync(path.join(bin, "kubectl"), 0o755);
  const applyRun = (extra: Record<string, string> = {}) => {
    const applied = path.join(bin, `applied-${runs + 1}`);
    writeFileSync(applied, "");
    const r = install("apply", EXACT, { PATH: `${bin}:${dir}:${process.env.PATH}`, FAKE_APPLIED: applied, ...extra });
    return { ...r, applies: readFileSync(applied, "utf8").split("\n### apply\n").filter((a) => a.trim()) };
  };
  const which = (apply: string) =>
    /kind: ConfigMap[\s\S]*name: sandbox-mirror\n/.test(apply) && !/kind: Deployment/.test(apply) ? "list"
    : /kind: Deployment\nmetadata:\n {2}name: sandbox-mirror\n/.test(apply) ? "deployment"
    : /kind: Namespace\nmetadata:\n {2}name: afk-sandbox-egress\n/.test(apply) ? "namespace" : "other";

  it("applies the namespace, then the list, then the Deployment, each its own apply", () => {
    const r = applyRun();
    expect(r.status, r.stderr).toBe(0);
    const order = r.applies.map(which).filter((w) => w !== "other");
    expect(order).toEqual(["namespace", "list", "deployment"]);
  });

  it("names the rendered ConfigMap's hash on the Deployment, so a change to the list rolls a pod that reads it", () => {
    const r = applyRun();
    const list = r.applies.find((a) => which(a) === "list")!;
    const hash = createHash("sha256").update(list + "\n").digest("hex").slice(0, 12);
    const deployment = r.applies.find((a) => which(a) === "deployment")!;
    expect(deployment).toContain(`afk.dev/providers: "${hash}"`);
    expect(list).toContain(readFileSync(path.join(ROOT, "deploy/terraform/throwaway/providers.json"), "utf8").split("\n")[1]);
  });

  it("stops before the Deployment where the list's apply is refused", () => {
    const r = applyRun({ FAKE_REFUSE_LIST: "1" });
    expect(r.status).not.toBe(0);
    expect(r.applies.map(which)).toContain("namespace");
    expect(r.applies.map(which)).not.toContain("deployment");
  });

  it("splits sandbox-egress.yaml at the mirror's Deployment, and fails where it has none", () => {
    const fn = readFileSync(INSTALL, "utf8").match(/^mirror_part\(\) \{[\s\S]*?^\}$/m)![0];
    const docs = "kind: Namespace\n---\napiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: sandbox-mirror\n---\nkind: Service";
    const part = (n: number, input: string) => spawnSync("bash", ["-c", `${fn}\nmirror_part ${n}`], { cwd: dir, input, encoding: "utf8" });
    expect(part(1, docs).stdout).toBe("kind: Namespace\n");
    expect(part(2, docs).stdout).toBe("---\napiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: sandbox-mirror\n---\nkind: Service\n");
    const none = part(2, "kind: Namespace\n---\nkind: Service");
    expect(none.status).toBe(1);
    expect(none.stderr).toBe("sandbox-egress.yaml has no Deployment sandbox-mirror\n");
  });
});
