import type { ClickOpPlanReading, ClickOpTerraform, ClickOpRunScript } from "./domain/click-ops";
import { TF_MARK } from "./click-op";
import { archive } from "./delivery/delivery-job";
import { expectedChangesCheck, type ExpectedReading } from "./delivery/terraform-executor";
import { pinnedLines } from "./delivery/terraform-device";
import { bareRepoPath } from "./git-remote";
import { git } from "./run-command";

/**
 * A click op's Terraform run (AFK-10226, part 7a of the click ops plan): the
 * script a delivery's click op runs once its run has signed in by device
 * code (`click-op-run.ts`), and how afk reads where it got to.
 *
 * - **The script is afk's,** written here for the run: the root's directory
 *   at the delivered commit and this build's expected-changes.sh, both
 *   packed into it, so the run's pod fetches nothing but what its provider's
 *   hosts answer. It plans, holds the saved plan to the target's pinned list
 *   (AFK-7276's check), holds it to the list again just before the apply,
 *   applies on a match alone, and plans again for the delivery's verify.
 * - **It says where it got to** in `afk-tf:` lines, names and actions alone:
 *   the check's own `AFK-EXPECTED:` reading, never a value. Terraform's own
 *   lines can't read as one, since the script breaks any that starts so.
 * - **Its exit** is 0 once the apply has run, 7 where the plan doesn't match
 *   the pin (nothing applied), 2 where the root or the check can't be read,
 *   4 where init or the plan failed and 5 where the apply did.
 */

export { TF_MARK };

/** The largest root, packed, a run takes: a ConfigMap holds a MiB, base64 grows it by a third, and a root is a few files. */
export const ROOT_PACK_BYTES = 512 * 1024;

/** base64 in lines of 76, as a heredoc holds it. */
function wrapped(bytes: Buffer): string {
  return (bytes.toString("base64").match(/.{1,76}/g) ?? []).join("\n");
}

/** A path afk writes into the script, quoted for sh. */
const quoted = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The script itself, from the root packed at its commit and the check. */
export function terraformScript(o: { root: Buffer; directory: string; expected: string; check: string }): string {
  return [
    "#!/bin/sh",
    "# afk's Terraform run (AFK-10226), written by afk for one click op: see click-op-terraform.ts.",
    "set -u",
    "export CHECKPOINT_DISABLE=1 TF_IN_AUTOMATION=1 TF_INPUT=0",
    'W=$(mktemp -d) || exit 2',
    `mark() { printf '%s %s\\n' '${TF_MARK}' "$*"; }`,
    // Terraform's own lines go on as they are, but none may read as a marker.
    `tf() { { terraform "$@" 2>&1; echo $? > "$W/rc"; } | sed 's/^${TF_MARK}/afk-tf :/'; return "$(cat "$W/rc")"; }`,
    `base64 -d > "$W/root.tgz" <<'AFK_ROOT'`,
    wrapped(o.root),
    "AFK_ROOT",
    `base64 -d > "$W/expected-changes.sh" <<'AFK_CHECK'`,
    wrapped(Buffer.from(o.check)),
    "AFK_CHECK",
    'tar -xzf "$W/root.tgz" -C "$W" || exit 2',
    `cd "$W"/${quoted(o.directory)} || exit 2`,
    "tf init -input=false -no-color || { mark failed init; exit 4; }",
    'tf plan -input=false -no-color -lock-timeout=60s -out="$W/plan" || { mark failed plan; exit 4; }',
    'terraform show -json "$W/plan" > "$W/plan.json" || { mark failed plan; exit 4; }',
    `out=$(sh "$W/expected-changes.sh" "$W/plan.json" ${quoted(o.expected)} 2>&1); rc=$?`,
    `printf '%s\\n' "$out" | grep -v '^AFK-EXPECTED: '`,
    `mark expected "$(printf '%s\\n' "$out" | sed -n 's/^AFK-EXPECTED: //p')"`,
    '[ "$rc" = 0 ] || exit "$rc"',
    // The saved plan held to the pin again just before its apply, as apply-saved does (criterion 5).
    `terraform show -json "$W/plan" > "$W/again.json" && sh "$W/expected-changes.sh" "$W/again.json" ${quoted(o.expected)} > /dev/null 2>&1 || { mark failed recheck; exit 7; }`,
    "mark applying",
    'tf apply -input=false -no-color "$W/plan" || { mark failed apply; exit 5; }',
    "mark applied",
    "tf plan -input=false -no-color -lock-timeout=60s -detailed-exitcode; v=$?",
    'case "$v" in 0) mark verified clean ;; 2) mark verified drift ;; *) mark failed verify ;; esac',
    "exit 0",
    "",
  ].join("\n");
}

/** The run's script and the pinned list's lines at the click op's commit, or why not: the root or its pin isn't there, or the root is too big to pack. */
export async function terraformRunAt(productSlug: string, repos: readonly string[], run: ClickOpRunScript, tf: ClickOpTerraform): Promise<{ text: string; pinned: string[] } | { refused: string }> {
  if (!repos.includes(run.repo)) return { refused: `${run.repo} is not one of this product's repos` };
  if (!/^[0-9a-f]{40}$/.test(run.commit)) return { refused: `${run.commit} is not a commit, by its whole hash` };
  const gitDir = bareRepoPath(productSlug, run.repo);
  const pin = `${tf.directory}/${tf.expected}`;
  const text = await git(["show", `${run.commit}:${pin}`], gitDir).catch(() => null);
  if (text === null) return { refused: `${run.repo} has no ${pin} at ${run.commit.slice(0, 7)}, so nothing is planned or applied` };
  const root = await archive(gitDir, run.commit, [tf.directory]);
  if (root.length > ROOT_PACK_BYTES) return { refused: `${tf.directory} packs to ${root.length} bytes: a run takes a root of ${ROOT_PACK_BYTES} at most` };
  return { text: terraformScript({ root, directory: tf.directory, expected: tf.expected, check: expectedChangesCheck() }), pinned: pinnedLines(text) };
}

/** What a Terraform run's script said of itself, in order. */
export interface TerraformMarks {
  expected: ExpectedReading | null;
  applying: boolean;
  applied: boolean;
  verified: "clean" | "drift" | null;
  /** The step that failed, where one did. */
  failed: string | null;
}

/** Read the `afk-tf:` lines among a run script's own lines. */
export function terraformMarks(lines: readonly string[]): TerraformMarks {
  const marks = lines.filter((l) => l.startsWith(`${TF_MARK} `)).map((l) => l.slice(TF_MARK.length + 1).trim());
  const expectedMark = marks.find((m) => m.startsWith("expected "));
  let expected: ExpectedReading | null = null;
  try {
    expected = expectedMark ? (JSON.parse(expectedMark.slice("expected ".length)) as ExpectedReading) : null;
  } catch {
    expected = null;
  }
  const verified = marks.find((m) => m.startsWith("verified "))?.slice("verified ".length);
  return {
    expected,
    applying: marks.includes("applying"),
    applied: marks.includes("applied"),
    verified: verified === "clean" || verified === "drift" ? verified : null,
    failed: marks.find((m) => m.startsWith("failed "))?.slice("failed ".length) ?? null,
  };
}

/**
 * The plan's lines as the pane lists them (desk-stopped-plan): each pinned
 * line the plan made, then each it made that the pin lacks, and the pinned
 * lines it didn't make. Worked out from the pin and the check's reading, so
 * the script prints nothing of the plan but what the check does.
 */
export function planLines(pinned: readonly string[], r: ExpectedReading): { lines: { line: string; pinned: boolean }[]; missing: string[] } {
  if (r.changes === 0) return { lines: [], missing: [] };
  const missing = [...(r.missing ?? [])];
  const left = [...missing];
  const made = pinned.filter((l) => {
    const i = left.indexOf(l);
    if (i === -1) return true;
    left.splice(i, 1);
    return false;
  });
  return { lines: [...made.map((line) => ({ line, pinned: true })), ...(r.extra ?? []).map((line) => ({ line, pinned: false }))], missing };
}

/**
 * The run's steps with what it has just said written in, each stamped `now`
 * the first time afk reads it: so a read that moves nothing returns the
 * reading as it was, and the store sees a write only where a step moved.
 */
export function nextReading(was: ClickOpPlanReading | null, o: { signedIn: boolean; marks: TerraformMarks; pinned: readonly string[]; now: string }): ClickOpPlanReading {
  const r: ClickOpPlanReading = was ? { ...was } : { signedIn: null, planned: null, matched: null, applying: null, applied: null, verified: null };
  const { marks, now } = o;
  const e = marks.expected;
  // Each step as this read says it, kept only where no read before said it.
  const said: Partial<ClickOpPlanReading> = {
    signedIn: o.signedIn ? now : null,
    planned: e && { at: now, ...planLines(o.pinned, e) },
    matched: e && { at: now, match: e.match },
    applying: marks.applying ? now : null,
    applied: marks.applied ? now : null,
    verified: marks.verified && { at: now, clean: marks.verified === "clean" },
  };
  for (const k of Object.keys(said) as (keyof ClickOpPlanReading)[]) if (!r[k] && said[k]) Object.assign(r, { [k]: said[k] });
  return r;
}

/** Whether two readings say the same: the store is written only where one moved. */
export function sameReading(a: ClickOpPlanReading | null, b: ClickOpPlanReading | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
