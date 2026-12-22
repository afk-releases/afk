import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { failedGate } from "../releases-read";
import { terraformJobTargetSchema } from "./targets";
import { executorEntrypoint, executorJob, expectedReading, mismatchLines } from "./terraform-executor";
import { pinnedMatch, pinnedMismatch } from "./terraform-job";
import { throwawayEntrypoint, throwawayJob } from "./throwaway-job";
import type { TerraformJobTargetSpec } from "../domain/releases";

/*
 * A saved plan held to a pinned list of changes (AFK-7276): the one check
 * both executors run (deploy/terraform/job/expected-changes.sh), the
 * delivery executor's save and apply-saved, the throwaway executor's plan
 * and apply, and what the adapter and Releases make of it.
 */

const hasJq = spawnSync("jq", ["--version"], { cwd: tmpdir() }).status === 0;
const JOB = path.join(process.cwd(), "deploy/terraform/job");

const change = (address: string, actions: string[]) => ({ address, type: address.split(".").at(-2), change: { actions, before: {}, after: {}, after_unknown: {} } });
const PLAN = [change("azurerm_storage_container.a", ["create"]), change("azurerm_key_vault_key.k", ["delete", "create"]), change("azurerm_role_assignment.r", ["no-op"]), change("data.azurerm_client_config.c", ["read"])];
const PINNED = "# the bootstrap's changes at this commit\ncreate azurerm_storage_container.a\n\ndelete,create azurerm_key_vault_key.k\n";

/** Runs the check on a plan of these changes against a file holding `pinned`, or none where it is null. */
function check(changes: unknown[], pinned: string | null) {
  const dir = mkdtempSync(path.join(tmpdir(), "tf-pinned-"));
  writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ resource_changes: changes }));
  if (pinned !== null) writeFileSync(path.join(dir, "expected-changes"), pinned);
  const r = spawnSync("sh", [path.join(JOB, "expected-changes.sh"), path.join(dir, "plan.json"), "expected-changes"], { encoding: "utf8", cwd: dir });
  return { out: r.stdout, err: r.stderr, code: r.status, reading: expectedReading(r.stdout) };
}

describe.skipIf(!hasJq)("the pinned list's check (AFK-7276)", () => {
  it("passes a plan whose changes are the file's lines, as apply.sh writes them: actions joined by commas, no-ops and reads left out, comments and blanks skipped", () => {
    const r = check(PLAN, PINNED);
    expect(r.code).toBe(0);
    expect(r.reading).toEqual({ file: "expected-changes", lines: 2, changes: 2, match: true });
    // A file saved with CRs and trailing blanks reads as written.
    expect(check(PLAN, "create azurerm_storage_container.a  \r\ndelete,create azurerm_key_vault_key.k\r\n").code).toBe(0);
  });

  it("refuses a plan with a line the file lacks, or lacking a line the file lists, naming each and no value", () => {
    const more = check([...PLAN, change("azurerm_role_assignment.new", ["create"])], PINNED);
    expect(more.code).toBe(7);
    expect(more.reading).toEqual({ file: "expected-changes", lines: 2, changes: 3, match: false, extra: ["create azurerm_role_assignment.new"], missing: [] });
    expect(more.err).toContain("REFUSED: the plan differs from expected-changes, so nothing is applied. The plan has, and the file lacks: create azurerm_role_assignment.new.");

    const fewer = check([PLAN[0]], PINNED);
    expect(fewer.code).toBe(7);
    expect(fewer.reading?.missing).toEqual(["delete,create azurerm_key_vault_key.k"]);
    expect(fewer.err).toContain("The file lists, and the plan lacks: delete,create azurerm_key_vault_key.k.");

    // Another action on the same address is a different line: a replace pinned as an update is refused.
    const other = check([PLAN[0], change("azurerm_key_vault_key.k", ["update"])], PINNED);
    expect(other.reading).toMatchObject({ match: false, extra: ["update azurerm_key_vault_key.k"], missing: ["delete,create azurerm_key_vault_key.k"] });
    // Compared as lists: a line pinned once matches one change, never two.
    expect(check([PLAN[0], PLAN[0], PLAN[1]], PINNED).code).toBe(7);
  });

  it("holds an import to the file, `import` leading its actions, so a plan of imports alone passes no pin that lacks them (AFK-9338)", () => {
    const imported = (address: string, actions: string[]) => ({ ...change(address, actions), change: { ...change(address, actions).change, importing: { id: "/subscriptions/x" } } });
    const imports = [imported("azurerm_resource_group.g", ["no-op"]), imported("azurerm_storage_account.s", ["update"])];
    const none = check(imports, "");
    expect(none.code).toBe(7);
    expect(none.reading).toEqual({ file: "expected-changes", lines: 0, changes: 2, match: false, extra: ["import azurerm_resource_group.g", "import,update azurerm_storage_account.s"], missing: [] });
    expect(check(imports, PINNED).code).toBe(7);
    // An import with an update pinned as a plain update is refused: the pin names the import.
    expect(check([imports[1]], "update azurerm_storage_account.s\n").reading).toMatchObject({ match: false, extra: ["import,update azurerm_storage_account.s"], missing: ["update azurerm_storage_account.s"] });
    const pinned = check([...PLAN, ...imports], `${PINNED}import azurerm_resource_group.g\nimport,update azurerm_storage_account.s\n`);
    expect(pinned.code).toBe(0);
    expect(pinned.reading).toEqual({ file: "expected-changes", lines: 4, changes: 4, match: true });
  });

  it("holds a plan that changes no resource to nothing, and refuses where the file isn't there", () => {
    const none = check([PLAN[2], PLAN[3]], PINNED);
    expect(none.code).toBe(0);
    expect(none.reading).toEqual({ file: "expected-changes", lines: 2, changes: 0, match: true });
    const gone = check(PLAN, null);
    expect(gone.code).toBe(2);
    expect(gone.err).toContain("REFUSED: expected-changes isn't in the root at this commit, so nothing is applied");
  });
});

describe.skipIf(!hasJq)("the delivery executor holds a saved plan to its target's pinned list (AFK-7276)", () => {
  /** Runs the entrypoint in a mode on a root whose plan has these changes, with the pinned list `pinned` where AFK_EXPECTED names it. */
  function run(mode: "plan" | "save" | "apply-saved", changes: unknown[], pinned: string | null, expected: string | null = "expected-changes") {
    const dir = mkdtempSync(path.join(tmpdir(), "tf-pinned-exec-"));
    const root = path.join(dir, "work", "r");
    mkdirSync(path.join(root, "job"), { recursive: true });
    writeFileSync(path.join(root, "job", "spec.json"), JSON.stringify({ credential: { kind: "env-secret", secret: "k" } }));
    if (pinned !== null) writeFileSync(path.join(root, "expected-changes"), pinned);
    writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ resource_changes: changes, prior_state: { values: { root_module: { resources: [{ mode: "managed" }, { mode: "managed" }, { mode: "managed" }] } } } }));
    mkdirSync(path.join(dir, "plan"));
    writeFileSync(path.join(dir, "plan", "tfplan"), "saved");
    mkdirSync(path.join(dir, "sa"));
    for (const [f, v] of [["namespace", "ns"], ["token", "t"], ["ca.crt", "c"]]) writeFileSync(path.join(dir, "sa", f), v);
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "apk"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    // A curl that records the Secret save would write; a terraform whose plan and saved plan show `changes`, and that records an apply.
    writeFileSync(path.join(bin, "curl"), `#!/bin/sh\ntouch "${dir}/saved"\n`, { mode: 0o755 });
    writeFileSync(
      path.join(bin, "terraform"),
      `#!/bin/sh\ncase "$1" in\n  init) exit 0 ;;\n  plan) for a in "$@"; do case "$a" in -out=*) echo plan > "\${a#-out=}" ;; esac; done; exit ${changes.length ? 2 : 0} ;;\n  show) cat "${dir}/plan.json" ;;\n  apply) touch "${dir}/applied"; echo "Apply complete! Resources: 1 added, 0 changed, 0 destroyed." ;;\n  output) echo '{}' ;;\nesac\n`,
      { mode: 0o755 },
    );
    const r = spawnSync("sh", [path.join(JOB, "entrypoint.sh")], {
      encoding: "utf8",
      cwd: dir,
      env: {
        NODE_ENV: "test", PATH: `${bin}:${process.env.PATH}`, MODE: mode, AFK_WORK: path.join(dir, "work"), AFK_ROOT: "r", AFK_TARGET: "root-infra", AFK_COMMIT: "abc", AFK_TREE: "def", AFK_SOURCE: "none",
        AFK_PLAN_SECRET: "tf-plan-x", AFK_PLAN_DIR: path.join(dir, "plan"), AFK_SA_DIR: path.join(dir, "sa"), ...(expected ? { AFK_EXPECTED: expected } : {}),
      },
    });
    return { out: r.stdout, err: r.stderr, code: r.status, saved: existsSync(path.join(dir, "saved")), applied: existsSync(path.join(dir, "applied")) };
  }

  it("saves a plan that matches, printing the match the adapter pins", () => {
    const r = run("save", PLAN, PINNED);
    expect(r.code).toBe(0);
    expect(r.saved).toBe(true);
    expect(expectedReading(r.out)).toEqual({ file: "expected-changes", lines: 2, changes: 2, match: true });
    expect(r.out).toContain("Saved the plan as Secret ns/tf-plan-x.");
  });

  it("saves nothing where the plan differs, exiting 7 with the lines that differ", () => {
    const r = run("save", [...PLAN, change("azurerm_role_assignment.new", ["create"])], PINNED);
    expect(r.code).toBe(7);
    expect(r.saved).toBe(false);
    expect(r.err).toContain("The plan has, and the file lacks: create azurerm_role_assignment.new.");
    expect(expectedReading(r.out)?.extra).toEqual(["create azurerm_role_assignment.new"]);
  });

  it("holds the saved plan to the file again before applying it, so a plan changed after its evaluation applies nothing", () => {
    const matched = run("apply-saved", PLAN, PINNED);
    expect(matched.code).toBe(0);
    expect(matched.applied).toBe(true);
    const changed = run("apply-saved", [PLAN[0]], PINNED);
    expect(changed.code).toBe(7);
    expect(changed.applied).toBe(false);
    expect(changed.err).toContain("REFUSED: the plan differs from expected-changes, so nothing is applied.");
  });

  it("runs as before where the target names no list, whatever file sits in the root, and in plan mode", () => {
    const saved = run("save", [...PLAN, change("azurerm_role_assignment.new", ["create"])], PINNED, null);
    expect(saved.code).toBe(0);
    expect(saved.saved).toBe(true);
    expect(saved.out).not.toContain("AFK-EXPECTED:");
    expect(run("apply-saved", [PLAN[0]], PINNED, null).applied).toBe(true);
    // Plan mode saves and applies nothing, so it holds nothing to the list.
    const plan = run("plan", [PLAN[0]], PINNED);
    expect(plan.code).toBe(0);
    expect(plan.out).not.toContain("AFK-EXPECTED:");
  });

  it("packs the check beside the entrypoint, and names the file in the Job's env only where the run names one", () => {
    const { script, check, hash } = executorEntrypoint();
    expect(script).toContain('sh "$CHECK"');
    expect(check).toBe(readFileSync(path.join(JOB, "expected-changes.sh"), "utf8"));
    expect(hash).toMatch(/^[0-9a-f]{8}$/);
    const base = { job: "j", namespace: "ns", target: "t", mode: "save" as const, root: "r", commit: "c", tree: "t", src: "s", plan: "p", source: "none" };
    const spec = { credential: { kind: "env-secret" as const, secret: "k" }, protect: [], burst: [], place: [], disposable: false };
    const env = (j: Record<string, unknown>) => (j as { spec: { template: { spec: { containers: { env: { name: string; value: string }[] }[] } } } }).spec.template.spec.containers[0].env;
    expect(env(executorJob({ ...base, expected: "expected-changes" }, spec))).toContainEqual({ name: "AFK_EXPECTED", value: "expected-changes" });
    expect(env(executorJob(base, spec)).map((e) => e.name)).not.toContain("AFK_EXPECTED");
  });
});

describe("the adapter's reading of the pinned list (AFK-7276)", () => {
  const SPEC: TerraformJobTargetSpec = { kind: "terraform-job", repo: "deploy", directory: "terraform/bootstrap", context: "c", namespace: "n", credential: null, health: null, expectedChanges: "expected-changes" };
  const mismatch = 'AFK-EXPECTED: {"file":"expected-changes","lines":2,"changes":3,"match":false,"extra":["create azurerm_role_assignment.new"],"missing":["update azurerm_key_vault.v"]}';

  it("turns a failed save's mismatch into the lines that differ, and leaves any other failure as it was", () => {
    const e = pinnedMismatch({ version: "0123456789abcdef" }, Object.assign(new Error("job n/tf-save failed"), { output: `afk-terraform job: ...\n${mismatch}\nREFUSED: ...` }));
    expect(e?.message).toBe(
      [
        "the plan at 0123456 doesn't match the 2 changes pinned in expected-changes, so nothing was saved or applied:",
        "  + create azurerm_role_assignment.new (in the plan, not in expected-changes)",
        "  - update azurerm_key_vault.v (in expected-changes, not in the plan)",
      ].join("\n"),
    );
    expect(pinnedMismatch({ version: "0123456789abcdef" }, Object.assign(new Error("job failed"), { output: "Error: quota" }))).toBeNull();
    expect(mismatchLines({ file: "f", lines: 0, changes: 1, match: false, extra: ["create a.b"] })).toEqual(["+ create a.b (in the plan, not in f)"]);
  });

  it("pins the file by its path in the repo and its line count on a match, fails closed where the Job printed none, and pins nothing where the target names no list", () => {
    expect(pinnedMatch(SPEC, 'AFK-EXPECTED: {"file":"expected-changes","lines":4,"changes":4,"match":true}')).toEqual({ expected: "terraform/bootstrap/expected-changes", expectedLines: "4" });
    expect(() => pinnedMatch(SPEC, "AFK-CHANGES: []")).toThrow(/printed no match for it, so nothing is applied/);
    expect(() => pinnedMatch(SPEC, mismatch)).toThrow(/nothing is applied/);
    expect(pinnedMatch({ ...SPEC, expectedChanges: null }, "AFK-CHANGES: []")).toEqual({});
    expect(pinnedMatch({ ...SPEC, expectedChanges: undefined }, "")).toEqual({});
  });

  it("takes a path inside the root as the target's list, and refuses one that leaves it", () => {
    const base = { kind: "terraform-job", repo: "deploy", directory: "terraform/bootstrap", context: "c", namespace: "n", credential: null, health: null };
    expect(terraformJobTargetSchema.parse({ ...base, expectedChanges: "expected-changes" }).expectedChanges).toBe("expected-changes");
    expect(terraformJobTargetSchema.parse({ ...base, expectedChanges: "pins/bootstrap.txt" }).expectedChanges).toBe("pins/bootstrap.txt");
    expect(terraformJobTargetSchema.parse(base).expectedChanges).toBeUndefined();
    for (const bad of ["../expected-changes", "/etc/passwd", ".hidden", "a/../b", "a b", ""]) expect(terraformJobTargetSchema.safeParse({ ...base, expectedChanges: bad }).success, bad).toBe(false);
  });
});

describe("a failed delivery on Releases (AFK-7276)", () => {
  it("says on the line that a plan didn't match its pinned changes, and in the sheet which lines differ", () => {
    const output = [
      "tf-save-0123456789ab-1: save of terraform/bootstrap at 0123456789ab, by executor abcd1234",
      "✗ the plan at 0123456 doesn't match the 2 changes pinned in expected-changes, so nothing was saved or applied:",
      "  + create azurerm_role_assignment.new (in the plan, not in expected-changes)",
    ].join("\n");
    expect(failedGate({ version: "0123456789abcdef", output })).toEqual({
      key: "failed",
      label: "0123456 didn't match its pinned changes: nothing applied",
      detail: "The delivery of 0123456 failed: the plan at 0123456 doesn't match the 2 changes pinned in expected-changes, so nothing was saved or applied:",
      mark: "not-yet",
      lines: ["+ create azurerm_role_assignment.new (in the plan, not in expected-changes)"],
    });
  });

  it("gives any other failure's why, and says where the record has none", () => {
    expect(failedGate({ version: "0123456789abcdef", output: "✗ job n/tf-apply failed" })).toEqual({ key: "failed", label: "the delivery of 0123456 failed", detail: "The delivery of 0123456 failed: job n/tf-apply failed", mark: "not-yet" });
    expect(failedGate({ version: "0123456789abcdef", output: null }).detail).toBe("The delivery of 0123456 failed, and its record says no why.");
  });
});

describe.skipIf(!hasJq || spawnSync("bash", ["--version"], { cwd: tmpdir() }).status !== 0)("the throwaway executor holds a plan to the call's pinned list (AFK-7276)", () => {
  /** Runs the executor's plan or apply on a root whose plan has these changes, with AFK_EXPECTED naming the root's list where `expected` is set. */
  function run(mode: "plan" | "apply", changes: unknown[], expected: string | null) {
    const dir = mkdtempSync(path.join(tmpdir(), "tw-pinned-"));
    writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ resource_changes: changes }));
    const curl = path.join(dir, "curl");
    writeFileSync(
      curl,
      `#!/bin/sh
out=/dev/null; w=""; url=""; method=GET
while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift ;; -w) w=$2; shift ;; -D) : > "$2"; shift ;; -X) method=$2; shift ;; -H|--data-binary|--data-urlencode|--noproxy) shift ;; http*) url=$1 ;; esac; shift; done
code=200
case "$method $url" in
  *"/afk/life") echo '{"seconds":3600,"tenant":"t","client":"c"}' > "$out" ;;
  *metadata/identity*) echo '{"access_token":"not-a-token","expires_in":"3599"}' > "$out" ;;
  *CostManagement*) echo '{"properties":{"rows":[[1,"GBP"]]}}' > "$out" ;;
  "GET "*/resourcegroups/afk-tw-afk-1-a*) echo '{"name":"afk-tw-afk-1-a","tags":{"afk-todo":"AFK-1","afk-expires":"2026-10-30T12:00:00Z"}}' > "$out" ;;
  *) echo '{}' > "$out"; code=404 ;;
esac
[ -n "$w" ] && printf $code
exit 0
`,
      { mode: 0o755 },
    );
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "terraform"),
      `#!/bin/sh\ncase "$1" in\n  version) echo '{"terraform_version":"1.16.7"}' ;;\n  init) exit 0 ;;\n  plan) exit ${changes.length ? 2 : 0} ;;\n  show) cat "${dir}/plan.json" ;;\n  apply) touch "${dir}/applied"; echo "Apply complete! Resources: 1 added, 0 changed, 0 destroyed." ;;\nesac\n`,
      { mode: 0o755 },
    );
    const root = path.join(dir, "work", "throwaway", "pinned");
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "expected-changes"), PINNED);
    // The check sits beside the executor, as the Job's ConfigMap packs it.
    const exe = path.join(dir, "src");
    mkdirSync(exe);
    const { script, check } = throwawayEntrypoint();
    writeFileSync(path.join(exe, "throwaway.sh"), script);
    writeFileSync(path.join(exe, "expected-changes.sh"), check);
    const r = spawnSync("bash", [path.join(exe, "throwaway.sh")], {
      encoding: "utf8",
      cwd: dir,
      env: {
        NODE_ENV: "test", PATH: `${bin}:${process.env.PATH}`, AFK_CURL: curl, MODE: mode, AFK_SUBSCRIPTION: "sub", AFK_GROUP: "afk-tw-afk-1-a", AFK_REF: "AFK-1", AFK_EXPIRES: "2026-10-30T12:00:00Z",
        AFK_LOCATION: "uksouth", AFK_ROOT: "throwaway/pinned", AFK_STATE_ACCOUNT: "st", AFK_STATE_CONTAINER: "tfstate", AFK_CEILING: "100", AFK_CURRENCY: "GBP",
        AFK_MIRROR: "http://10.0.0.1:8080", AFK_PROVIDERS: "[]", AFK_VARS: "{}", AFK_WORK: path.join(dir, "work"), AFK_TOKEN_URL: "http://127.0.0.1:50342/metadata/identity/oauth2/token", AFK_SPEND_SLEEP: "0",
        ...(expected ? { AFK_EXPECTED: expected } : {}),
      },
    });
    return { out: r.stdout + r.stderr, code: r.status, applied: existsSync(path.join(dir, "applied")) };
  }

  it("applies a plan that matches, and applies nothing where it differs, saying which lines", () => {
    const matched = run("apply", PLAN, "expected-changes");
    expect(matched.code).toBe(0);
    expect(matched.applied).toBe(true);
    expect(matched.out).toContain('AFK-EXPECTED: {"file":"expected-changes","lines":2,"changes":2,"match":true}');

    const differs = run("apply", [...PLAN, change("azurerm_role_assignment.new", ["create"])], "expected-changes");
    expect(differs.code).toBe(7);
    expect(differs.applied).toBe(false);
    expect(differs.out).toContain("REFUSED: the plan differs from expected-changes, so nothing is applied. The plan has, and the file lacks: create azurerm_role_assignment.new.");
    // A plan says so too, so a Do can read its pin before it applies.
    expect(run("plan", [PLAN[0]], "expected-changes").out).toContain("The file lists, and the plan lacks: delete,create azurerm_key_vault_key.k.");
  });

  it("runs as before where the call names no list", () => {
    const r = run("apply", [PLAN[0]], null);
    expect(r.code).toBe(0);
    expect(r.applied).toBe(true);
    expect(r.out).not.toContain("AFK-EXPECTED:");
  });

  it("packs the same check the delivery executor runs, and names the file in the Job's env only where the call does", () => {
    expect(throwawayEntrypoint().check).toBe(executorEntrypoint().check);
    const base = { job: "j", namespace: "ns", serviceAccount: "sa", mode: "apply" as const, src: "s", subscription: "sub", stateAccount: "st", stateContainer: "c", proxy: "10.0.0.1:3128", mirror: "http://10.0.0.1:8080" };
    const env = (j: Record<string, unknown>) => (j as { spec: { template: { spec: { containers: { name: string; env: { name: string; value: string }[] }[] } } } }).spec.template.spec.containers.flatMap((c) => c.env ?? []);
    expect(env(throwawayJob({ ...base, expected: "expected-changes" }))).toContainEqual({ name: "AFK_EXPECTED", value: "expected-changes" });
    expect(env(throwawayJob(base)).map((e) => e.name)).not.toContain("AFK_EXPECTED");
  });
});
