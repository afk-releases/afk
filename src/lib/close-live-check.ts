import { AFK_TODO_FORMAT, todoOfTrailer } from "./commit-todo";
import { readDeliveryWait } from "./delivery-wait";
import { run, tool } from "./delivery/exec";
import { bareOf, isAncestor } from "./delivery/verdicts";
import type { Product } from "./domain/products";
import type { Todo } from "./domain/todos";
import { isMet } from "./needs";
import { reposTaken } from "./place-carries";
import { formatDay } from "./scheduled";
import { dayKey } from "./board-calendar";
import { listDeliveryTargets } from "./store/bound/deliveries";
import { landedOfRef } from "./store/bound/landings";
import { needsOf } from "./store/bound/needs";
import { getTodo } from "./store/bound/products";
import { deliveryWaitOf } from "./target-holds";
import { MAIN_UNREAD, mainRefOf } from "./main-ref";
import { normalizeRef } from "./refs";

/**
 * A Do names its live check as it closes (AFK-7642).
 *
 * Code a delivery target runs behaves as the change says only once a
 * delivery carries it, so a Do that landed such code closes its own todo
 * done naming either the open todo that will read the change there
 * (`live_check`) or why nothing will (`no_live_check`). Without one,
 * `close_todo` refuses, naming the commits. Before this, a Do met the rule
 * only where its todo or its Verify said so, and a tech lead wake found the
 * misses hours later by reading every closing body.
 *
 * What counts as landed is every commit on a repo's main whose `Afk-Todo`
 * trailer names the todo, in each repo a delivery target takes where the
 * todo has a landed landing. A commit that changed only tests, documents or
 * eval cases asks for neither.
 */

/** A commit of the todo's that changed code a target runs: its full sha, its subject. */
export interface CodeCommit {
  sha: string;
  subject: string;
}

/** Tests: `*.test.*`, `*.spec.*`, `*.tftest.hcl`, `*.fixture.*` and `e2e/**`. A `*-testing.ts` helper is code, since other code may import it. */
const TEST = /(^|\/)e2e\/|\.(test|spec|fixture)\.[^/]+$|\.tftest\.hcl$/;
/** Eval cases, in both their forms. */
const EVAL = /^plugin\/afk\/(evals|evals-by-command)\//;

/**
 * Whether a changed path is code: anything but a test, an eval case or a
 * document. Documents are `docs/**`, any `README.md` and a `*.md` at a
 * repo's root; every other `.md` is code, since skills, starter texts and
 * the breakglass kit's commands are read as they run.
 */
export function isCode(file: string): boolean {
  if (TEST.test(file) || EVAL.test(file)) return false;
  if (file.startsWith("docs/") || /(^|\/)README\.md$/.test(file)) return false;
  if (!file.includes("/") && file.endsWith(".md")) return false;
  return true;
}

/** The commits of `ref` on a repo's main that changed code, newest first, from `git log`'s record of them. */
export function codeCommitsIn(log: string, ref: string): CodeCommit[] {
  const out: CodeCommit[] = [];
  for (const record of log.split("\x1e")) {
    const [head, ...rest] = record.split("\n");
    const [sha, subject, trailer] = head.split("\x1f");
    if (!sha || todoOfTrailer(trailer) !== ref) continue;
    const files = rest.map((f) => f.trim()).filter(Boolean);
    if (files.some(isCode)) out.push({ sha: sha.trim(), subject: subject ?? "" });
  }
  return out;
}

/**
 * The commits `ref` landed that changed code a delivery target runs, newest
 * first, by repo: only repos a target of the product takes, and only where
 * the todo has a landed landing there. Empty where it landed none.
 */
export async function landedCode(product: Product, ref: string): Promise<Map<string, CodeCommit[]>> {
  const out = new Map<string, CodeCommit[]>();
  const landedIn = new Set((await landedOfRef(product.id, ref)).map((l) => l.repoName));
  if (landedIn.size === 0) return out;
  const taken = new Set((await listDeliveryTargets(product.id)).flatMap(reposTaken));
  for (const repo of product.repos) {
    if (!landedIn.has(repo.name) || !taken.has(repo.name)) continue;
    const git = await bareOf(product, repo.name);
    const main = await mainRefOf(git);
    if (!main) throw new Error(`${repo.name}: ${MAIN_UNREAD}, so whether ${ref} landed code a delivery target runs there can't be read`);
    const log = await run(tool("git"), ["log", `--format=%x1e%H%x1f%s%x1f${AFK_TODO_FORMAT}`, "--name-only", "-F", `--grep=${ref}`, main], { cwd: git });
    if (!log.ok) continue;
    const commits = codeCommitsIn(log.stdout, ref);
    if (commits.length > 0) out.set(repo.name, commits);
  }
  return out;
}

const short = (sha: string) => sha.slice(0, 7);

/** The landed code commits as the refusal lists them. */
function listed(code: Map<string, CodeCommit[]>): string[] {
  return [...code].flatMap(([repo, commits]) => commits.map((c) => `- ${repo} ${short(c.sha)} ${c.subject}`));
}

/** What close_todo says to a done close of landed code that names neither. */
export function sayNamesNeither(ref: string, code: Map<string, CodeCommit[]>): string {
  return [
    `${ref} can't close done yet: it landed code that a delivery target runs, and the change behaves as it says there only once a delivery carries it.`,
    ...listed(code),
    "Call close_todo again with one of:",
    "- live_check: the ref of an open todo that reads the change where it runs, with a delivery wait on a commit carrying the newest commit above in its repo (update_todo's wait, or the parked Do's wait_for), or with an unmet need that holds it until a place can show the case. File it first with add_todo where none exists: its title names the work, opening with its verb, such as \"Check that…\" or \"Read…\", and says what it reads and where, and the ref of the todo you are closing goes in its body.",
    "- no_live_check: why no delivery will show it, in the words your closing body gives too, such as a harm only a shape no installation runs, a person's act that is itself the check, or a model's behaviour beyond one session.",
  ].join("\n");
}

/**
 * Why `liveRef` can't be the live check of `closing`'s landed code, or null
 * where it can: an open todo of the same product, not `closing` itself,
 * with an unmet delivery wait whose commit carries the newest code commit
 * in the wait's repo; or an unmet need other than `closing`; or, where a
 * finished delivery already carries that commit (so no wait can be
 * written), none at all.
 */
export async function liveCheckProblem(product: Product, closing: Pick<Todo, "id" | "ref">, liveRef: string, code: Map<string, CodeCommit[]>): Promise<string | null> {
  const check = await getTodo(liveRef.trim());
  if (!check || check.productId !== product.id) return `no todo ${liveRef} on ${product.name}: live_check names an open todo of this product by its ref`;
  if (check.id === closing.id) return `live_check names ${closing.ref} itself, which this close ends: name the todo that reads the change after it`;
  if (check.state !== "open") return `${check.ref} is closed, so nothing will read the change: name an open todo`;
  const wait = deliveryWaitOf(check)?.wait;
  if (wait) {
    const newest = code.get(wait.repo)?.[0];
    if (!newest) return `${check.ref} waits for ${wait.target} to carry ${wait.repo} ${short(wait.commit)}, but ${closing.ref} landed no code in ${wait.repo}: wait on ${[...code.keys()].join(" or ")}`;
    if (await isAncestor(await bareOf(product, wait.repo), newest.sha, wait.commit)) return null;
    return `${check.ref} waits for ${wait.target} to carry ${wait.repo} ${short(wait.commit)}, which doesn't carry ${short(newest.sha)}, the newest code ${closing.ref} landed there, so the wait can lift before that commit is delivered: set the wait on ${short(newest.sha)} or a later commit`;
  }
  const needs = (await needsOf(check.id)).needs;
  if (needs.some((need) => need.id !== closing.id && !isMet(need))) return null;
  for (const [repo, commits] of code) {
    for (const target of await listDeliveryTargets(product.id)) {
      if (!reposTaken(target).includes(repo)) continue;
      if ((await readDeliveryWait(product, { target: target.name, repo, commit: commits[0].sha })).state === "met") return null;
    }
  }
  return `${check.ref} has no delivery wait and no unmet need, so it would start before any delivery carries the change: set its wait on a delivery carrying ${[...code].map(([repo, c]) => `${repo} ${short(c[0].sha)}`).join(" or ")}, or a need on the todo that brings a place to show it`;
}

/** The dated line a close naming its live check, or why there is none, adds to the body. */
export function liveCheckLine(said: { liveCheck?: string; noLiveCheck?: string }, now = new Date()): string {
  const day = formatDay(dayKey(now));
  return said.liveCheck
    ? `**Live check, named at close on ${day}:** ${said.liveCheck.trim()}.`
    : `**No live check, said at close on ${day}:** ${said.noLiveCheck!.trim()}`;
}

/** The names a close of a session's own todo gives its live check by, as close_todo takes them. */
export interface LiveCheckNamed {
  live_check?: string;
  no_live_check?: string;
}

/**
 * The dated line a close of the session's own todo done adds (AFK-7642):
 * landed code a target runs names its live check, or why there is none, and
 * the close is refused where it names neither, both, or a live check that
 * doesn't read the change. Null where it names neither and landed no code.
 */
export async function closingLiveLine(product: Product, target: Pick<Todo, "id" | "ref">, named: LiveCheckNamed): Promise<string | null> {
  const liveCheck = named.live_check?.trim() || undefined;
  const noLiveCheck = named.no_live_check?.trim() || undefined;
  await refuseLiveCheck(product, target, liveCheck, noLiveCheck);
  if (!liveCheck && !noLiveCheck) return null;
  return liveCheckLine({ liveCheck: liveCheck ? normalizeRef(liveCheck) : undefined, noLiveCheck: named.no_live_check });
}

/** Refuse a close that names both, or, where it landed code a target runs, neither or a live check that doesn't read it. */
async function refuseLiveCheck(product: Product, target: Pick<Todo, "id" | "ref">, liveCheck: string | undefined, noLiveCheck: string | undefined): Promise<void> {
  if (liveCheck && noLiveCheck) throw new Error("name one of live_check and no_live_check, not both");
  const code = await landedCode(product, target.ref);
  if (code.size === 0) return;
  if (!liveCheck && !noLiveCheck) throw new Error(sayNamesNeither(target.ref, code));
  const problem = liveCheck ? await liveCheckProblem(product, target, liveCheck, code) : null;
  if (problem) throw new Error(problem);
}
