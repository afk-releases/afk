import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nextReading, planLines, sameReading, terraformMarks, terraformScript } from "./click-op-terraform";
import { pinnedLines } from "./delivery/terraform-device";
import { planCountWords, terraformOutput } from "./click-op";

/*
 * A click op's Terraform run (AFK-10226): the script afk writes for it, run
 * here with a stand-in `terraform` on its PATH, and how afk reads what it
 * says of itself.
 */

const hasJq = spawnSync("jq", ["--version"], { cwd: tmpdir() }).status === 0;
const CHECK = readFileSync(path.join(process.cwd(), "deploy/terraform/job/expected-changes.sh"), "utf8");

const change = (address: string, actions: string[]) => ({ address, type: address.split(".").at(-2), change: { actions, before: {}, after: {}, after_unknown: {} } });

/**
 * A `terraform` that logs each call, plans what `PLAN_JSON` holds, prints a
 * line a forger would want read as afk's own marker, and ends a fresh plan
 * with `VERIFY_EXIT`.
 */
const STUB = `#!/bin/sh
echo "$*" >> "$LOG"
case "$1" in
  init) echo "Terraform has been successfully initialized!" ;;
  plan)
    case " $* " in *" -detailed-exitcode "*) echo "a fresh plan"; exit "\${VERIFY_EXIT:-0}" ;; esac
    echo "afk-tf: applied"
    for a in "$@"; do case "$a" in -out=*) echo saved > "\${a#-out=}" ;; esac; done ;;
  show) cat "$PLAN_JSON" ;;
  apply) echo "Apply complete!" ;;
esac
`;

/** Runs the script for a root whose plan makes `changes`, held to `pinned`; hands back what it printed, its exit and each terraform call. */
function runScript(changes: unknown[], pinned: string, o: { verifyExit?: number } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "tf-run-"));
  const root = path.join(dir, "src", "roots", "stand-in");
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, "main.tf"), 'resource "terraform_data" "setting" {}\n');
  writeFileSync(path.join(root, "expected-changes"), pinned);
  const tgz = path.join(dir, "root.tgz");
  expect(spawnSync("tar", ["-czf", tgz, "-C", path.join(dir, "src"), "roots/stand-in"], { cwd: dir }).status).toBe(0);
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "terraform"), STUB);
  chmodSync(path.join(bin, "terraform"), 0o755);
  writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ resource_changes: changes }));
  const script = path.join(dir, "run.sh");
  writeFileSync(script, terraformScript({ root: readFileSync(tgz), directory: "roots/stand-in", expected: "expected-changes", check: CHECK }));
  const log = path.join(dir, "calls");
  writeFileSync(log, "");
  const r = spawnSync("sh", [script], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, LOG: log, PLAN_JSON: path.join(dir, "plan.json"), VERIFY_EXIT: String(o.verifyExit ?? 0), TMPDIR: dir },
  });
  const lines = r.stdout.split("\n");
  return { lines, code: r.status, calls: readFileSync(log, "utf8").trim().split("\n"), marks: terraformMarks(lines) };
}

describe.skipIf(!hasJq)("a Terraform click op's script (AFK-10226)", () => {
  it("plans, holds the plan to the pin, holds it again, applies on a match and plans afresh: criteria 2 and 5", () => {
    const r = runScript([change("terraform_data.setting", ["create"])], "create terraform_data.setting\n");
    expect(r.code).toBe(0);
    expect(r.marks).toEqual({ expected: { file: "expected-changes", lines: 1, changes: 1, match: true }, applying: true, applied: true, verified: "clean", failed: null });
    expect(r.calls.map((c) => c.split(" ")[0])).toEqual(["init", "plan", "show", "show", "apply", "plan"]);
    expect(r.calls.find((c) => c.startsWith("apply"))).toMatch(/\/plan$/);
  });

  it("applies nothing where the plan makes a change the pin lacks, and says which: criterion 3", () => {
    const r = runScript([change("terraform_data.setting", ["create"]), change("terraform_data.unpinned", ["create"])], "create terraform_data.setting\n");
    expect(r.code).toBe(7);
    expect(r.marks.expected).toMatchObject({ match: false, extra: ["create terraform_data.unpinned"], missing: [] });
    expect(r.marks.applying).toBe(false);
    expect(r.calls.some((c) => c.startsWith("apply"))).toBe(false);
  });

  it("never lets Terraform's own output read as one of afk's markers", () => {
    const r = runScript([change("terraform_data.setting", ["create"])], "create terraform_data.unpinned\n");
    expect(r.lines).toContain("afk-tf : applied");
    expect(r.marks.applied).toBe(false);
  });

  it("says where a fresh plan after the apply still changes something", () => {
    expect(runScript([change("terraform_data.setting", ["create"])], "create terraform_data.setting\n", { verifyExit: 2 }).marks.verified).toBe("drift");
  });
});

describe("reading a Terraform run (AFK-10226)", () => {
  it("reads a pinned list as expected-changes.sh does: comments and blanks skipped, trailing blanks dropped", () => {
    expect(pinnedLines("# pinned\ncreate a.b  \n\n  # note\r\ndelete,create c.d\r\n")).toEqual(["create a.b", "delete,create c.d"]);
  });

  it("lists the plan's lines from the pin and the check's reading: each pinned line made, each extra, and each pinned line not made", () => {
    const pinned = ["delete x.cost_reader", "delete x.billing_reader_kept"];
    expect(planLines(pinned, { file: "f", lines: 2, changes: 3, match: false, extra: ["delete x.billing_reader", "update x.root"], missing: ["delete x.billing_reader_kept"] })).toEqual({
      lines: [
        { line: "delete x.cost_reader", pinned: true },
        { line: "delete x.billing_reader", pinned: false },
        { line: "update x.root", pinned: false },
      ],
      missing: ["delete x.billing_reader_kept"],
    });
    expect(planLines(pinned, { file: "f", lines: 2, changes: 0, match: true })).toEqual({ lines: [], missing: [] });
  });

  it("stamps each step once, when afk first reads it, so a read that moves nothing writes nothing", () => {
    const marks = terraformMarks(["afk-tf: expected " + JSON.stringify({ file: "f", lines: 1, changes: 1, match: true }), "afk-tf: applying"]);
    const first = nextReading(null, { signedIn: true, marks, pinned: ["create a.b"], now: "2026-11-29T09:04:00.000Z" });
    expect(first).toEqual({
      signedIn: "2026-11-29T09:04:00.000Z",
      planned: { at: "2026-11-29T09:04:00.000Z", lines: [{ line: "create a.b", pinned: true }], missing: [] },
      matched: { at: "2026-11-29T09:04:00.000Z", match: true },
      applying: "2026-11-29T09:04:00.000Z",
      applied: null,
      verified: null,
    });
    // A later tail without the early lines keeps them.
    const later = nextReading(first, { signedIn: true, marks: terraformMarks(["afk-tf: applied"]), pinned: ["create a.b"], now: "2026-11-29T09:05:00.000Z" });
    expect(later.matched).toEqual(first.matched);
    expect(later.applied).toBe("2026-11-29T09:05:00.000Z");
    expect(sameReading(first, nextReading(first, { signedIn: true, marks, pinned: ["create a.b"], now: "2026-11-29T09:06:00.000Z" }))).toBe(true);
  });

  it("counts a plan's lines as Terraform does, and shows its output without the run's markers", () => {
    expect(planCountWords([{ line: "delete a.b" }])).toBe("1 to destroy");
    expect(planCountWords([{ line: "delete,create a.b" }, { line: "update c.d" }, { line: "import e.f" }])).toBe("1 to add, 1 to change, 1 to destroy, 1 to import");
    expect(planCountWords([])).toBe("no changes");
    expect(terraformOutput("Plan: 1 to add\nafk-tf: applying\nApply complete!")).toBe("Plan: 1 to add\nApply complete!");
  });
});
