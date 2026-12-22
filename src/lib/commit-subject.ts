import { parse as parseYaml } from "yaml";
import { run } from "./run-command";

/**
 * The base of the commit standard (AFK-2218, AFK-2202's plan): a subject is
 * a headline of 72 characters at most, which is where GitHub cuts it. The
 * subject is what git's `%s` gives: the message's first paragraph, its
 * lines joined by a space (AFK-3174), so a body run on from the first line
 * with no blank line between counts whole, as every `%s` reader shows it.
 * It is counted in characters (code points), not bytes, so a `—` or a `·`
 * counts as one. It holds on every
 * commit a landing carries, on every repo on the lander: a Do hears it
 * when it asks for its Verify (`askVerify`), and the lander's preview names
 * what the confirming call refuses (`requestLanding`), which is the
 * backstop for a landing no Verify gates.
 */
export const SUBJECT_MAX = 72;

/** A subject's length in characters, not bytes or UTF-16 units. */
export const subjectLength = (subject: string): number => [...subject].length;

/** A commit whose subject runs past the cap. */
export interface LongSubject {
  sha: string;
  subject: string;
  length: number;
}

/** How a read runs git: `run`, or a caller's own that keeps answers (the lander's, AFK-14743). */
type GitRun = typeof run;

/**
 * Each commit in `base..head` with its subject as git's `%s` gives it,
 * oldest first. Merges are left out, since the lander's rebase drops them
 * and their messages never land.
 */
export async function subjectsOf(gitDir: string, base: string, head: string, git: GitRun = run): Promise<{ sha: string; subject: string }[]> {
  const r = await git("git", ["log", "--reverse", "--no-merges", "--format=%h%x1f%s%x1e", `${base}..${head}`], gitDir);
  if (!r.ok) throw new Error(`the commits on ${head.slice(0, 7)} couldn't be read: ${r.stderr.slice(0, 300)}`);
  const out: { sha: string; subject: string }[] = [];
  for (const record of r.stdout.split("\x1e")) {
    const at = record.indexOf("\x1f");
    if (at < 0) continue;
    out.push({ sha: record.slice(0, at).trim(), subject: record.slice(at + 1) });
  }
  return out;
}

/** The commits in `base..head` whose subject runs past the cap, oldest first. */
export async function longSubjects(gitDir: string, base: string, head: string, git: GitRun = run): Promise<LongSubject[]> {
  return (await subjectsOf(gitDir, base, head, git))
    .map(({ sha, subject }) => ({ sha, subject, length: subjectLength(subject) }))
    .filter((l) => l.length > SUBJECT_MAX);
}

/** Each over-long commit as a refusal names it. */
const named = (long: readonly LongSubject[]): string => long.map((l) => `${l.sha} (${l.length} characters): "${l.subject}"`).join("; ");

/** How to reword, for a session that can't rebase interactively. */
export const REWORD_HOW =
  "Reword the tip with `git commit --amend`; for an older commit, rewrite the branch as one commit (`git reset --soft $(git merge-base origin/main HEAD)`, then commit) or with `git rebase --exec` running a `git commit --amend` on each commit named. Interactive rebase isn't open to a session. Keep the detail in the body, below a blank line. Then push the branch again with `--force`.";

/** What the first `land` call says of over-long subjects, or null where there are none. */
export function longSubjectsNote(long: readonly LongSubject[]): string | null {
  if (long.length === 0) return null;
  return `${long.length === 1 ? "This commit's subject runs" : "These commits' subjects run"} past ${SUBJECT_MAX} characters, and the confirming call refuses ${long.length === 1 ? "it" : "them"}: ${named(long)}. A subject is a headline of ${SUBJECT_MAX} characters at most. ${REWORD_HOW}`;
}

/** Why a landing, or a Verify asked for, is refused for over-long subjects. */
export function longSubjectsRefusal(long: readonly LongSubject[], what: "landed" | "verify"): string {
  const s = long.length === 1;
  const where = what === "landed" ? "Nothing landed, and main didn't move." : "No Verify was asked for.";
  const then = what === "landed" ? "and call land again without what, paths and diff for a fresh preview" : "and ask for your Verify again";
  return `${s ? "A commit" : `${long.length} commits`} on this branch ${s ? "carries a subject" : "carry subjects"} over ${SUBJECT_MAX} characters, counted as characters, not bytes: ${named(long)}. ${where} A subject is a headline of ${SUBJECT_MAX} characters at most. ${REWORD_HOW.replace(/\.$/, "")}, ${then}.`;
}

/**
 * A repo's own rule on top of the base (AFK-3174): where main's
 * `.afk/commits.yaml` says `subject_ref: end`, every subject ends with the
 * ref of the todo whose branch it is, in brackets, as `(AFK-2141)`. It is
 * the repo's convention, declared beside its AGENTS.md and published with
 * it, so it is read from main, never from the branch it judges. A file that
 * doesn't parse, or names anything else, declares nothing: the Verify still
 * reads the subjects against AGENTS.md, and a Do can't land a fix to main's
 * file past a gate that refuses every round.
 */
export const COMMITS_PATH = ".afk/commits.yaml";

/**
 * What main's `.afk/commits.yaml` declares of this repo's subjects: whether
 * each ends with its ref (`subject_ref: end`), and whether each is a
 * statement rather than a command (`subject_form: statement`, AFK-4572,
 * read in `subject-form.ts`). A key with any other value, or a file that
 * doesn't parse, declares nothing. Any other key is passed over, so a
 * release older than a key reads the file as it did and gates nothing new.
 */
export interface CommitsDeclared {
  subjectRef: boolean;
  subjectForm: boolean;
}

/** What main (`mainRef`, in `gitDir`) declares of its subjects. */
export async function commitsDeclared(gitDir: string, mainRef: string): Promise<CommitsDeclared> {
  const none = { subjectRef: false, subjectForm: false };
  const r = await run("git", ["show", `${mainRef}:${COMMITS_PATH}`], gitDir);
  if (!r.ok) return none;
  try {
    const file: unknown = parseYaml(r.stdout);
    if (typeof file !== "object" || file === null) return none;
    const f = file as Record<string, unknown>;
    return { subjectRef: f.subject_ref === "end", subjectForm: f.subject_form === "statement" };
  } catch {
    return none;
  }
}

/** A commit whose subject doesn't end with its ref. */
export type UnrefSubject = { sha: string; subject: string };

/** The commits in `base..head` whose subject doesn't end with ` (<ref>)`, oldest first. */
export async function unrefSubjects(gitDir: string, base: string, head: string, ref: string): Promise<UnrefSubject[]> {
  const end = ` (${ref})`;
  return (await subjectsOf(gitDir, base, head)).filter((c) => !c.subject.endsWith(end));
}

/** Why a Verify asked for is refused for subjects without their ref. */
export function unrefSubjectsRefusal(unref: readonly UnrefSubject[], ref: string): string {
  const s = unref.length === 1;
  const list = unref.map((u) => `${u.sha}: "${u.subject}"`).join("; ");
  return `${s ? "A commit" : `${unref.length} commits`} on this branch ${s ? "has a subject" : "have subjects"} that ${s ? "doesn't" : "don't"} end with the todo's ref, as main's ${COMMITS_PATH} asks of this repo: ${list}. No Verify was asked for. End each subject with \` (${ref})\`, as \`The hub's door answers GET /api/version without sign-in (${ref})\`, with no ref at the front, and within ${SUBJECT_MAX} characters, ref included. ${REWORD_HOW.replace(/\.$/, "")}, and ask for your Verify again.`;
}

/**
 * A subject the lander or the release train writes itself, held to the cap:
 * `full` where it fits, else `short`, which must.
 */
export function cappedSubject(full: string, short: string): string {
  if (subjectLength(full) <= SUBJECT_MAX) return full;
  if (subjectLength(short) > SUBJECT_MAX) throw new Error(`"${short}" runs past ${SUBJECT_MAX} characters`);
  return short;
}
