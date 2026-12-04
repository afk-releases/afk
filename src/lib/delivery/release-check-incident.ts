import { tail } from "../check-place";
import type { CheckRun } from "../domain/chrome-status";
import type { Product } from "../domain/products";
import { bareRepoPath } from "../git-remote";
import { landingsLandedAt } from "../store/bound/landings";
import { claimReleaseIncident, dropReleaseIncidentClaim, markReleaseIncident, releaseIncidentOf, releaseRunsOf } from "../store/bound/release-runs";
import { listOpenTodosForProduct, setTodoIncident, todoPrefixFor } from "../store/bound/products";
import { appendTodoBody, createTodoWith } from "../store/bound/todo-writes";
import type { ReportedTest } from "../test-report";
import { fitOnPlan } from "../title-cut";
import type { CheckGate } from "./release-check";
import { whenWords } from "./release-check-lines";
import { commitsBetween, isAncestor } from "./verdicts";

/**
 * The release gate's incidents (AFK-11878): a red whole run of a check files
 * one in the plan's words, naming the run, its failing tests, its output's
 * tail and the newest release commit whose run passed, with the landings
 * since; a later red run while it is open adds a Seen again line.
 */

const short = (sha: string) => sha.slice(0, 7);
const filesWord = (n: number) => `${n} test file${n === 1 ? "" : "s"}`;

/** How many failing tests an incident names before it counts the rest. */
const NAMED_TESTS = 40;

/**
 * The open incident afk's release gate filed for a repo's check, where one
 * stands: the one a later red run adds a line to. Found by the ref its red
 * runs store, never by its title, which a person or a session may retitle
 * (AFK-12383).
 */
async function openIncident(product: Product, gate: CheckGate): Promise<{ id: string; ref: string } | null> {
  const open = (await listOpenTodosForProduct(product.id)).filter((t) => t.filerPart === "release_gate" && t.incident);
  const ref = await releaseIncidentOf(product.id, gate, open.map((t) => t.ref));
  const found = open.find((t) => t.ref === ref);
  return found ? { id: found.id, ref: found.ref } : null;
}

/** The refs of the landings of `repo` between two commits, oldest first; empty where git can't read the range. */
async function landingsBetween(product: Product, repo: string, from: string, to: string): Promise<string[]> {
  const commits = await commitsBetween(bareRepoPath(product.slug, repo), from, to, null).catch(() => []);
  if (!commits.length) return [];
  const landed = new Map((await landingsLandedAt(product.id, repo, commits.map((c) => c.sha))).map((l) => [l.landedSha!, l.ref]));
  return [...commits].reverse().flatMap((c) => (landed.has(c.sha) ? [landed.get(c.sha)!] : []));
}

/**
 * A red run's incident, in the plan's words (AFK-11878): filed where none is
 * open for the repo and check, else a Seen again line on the open one. Its
 * ref is kept on the run, claimed before either is written, so neither is
 * told twice; null where another teller holds the claim.
 */
export async function tellIncident(product: Product, gate: CheckGate, run: CheckRun, tests: readonly ReportedTest[]): Promise<string | null> {
  // Claimed first, so the run's own end and the sweep never both tell it.
  if (!(await claimReleaseIncident(run.id))) return null;
  try {
    const open = await openIncident(product, gate);
    const ref = open ? await seenAgain(product, gate, run, open) : await fileIncident(product, gate, run, tests);
    await markReleaseIncident(run.id, ref);
    return ref;
  } catch (e) {
    await dropReleaseIncidentClaim(run.id);
    throw e;
  }
}

/** " in 3 test files" where the red run's report named any, " (a check it needs failed)" where it was skipped for a need, else nothing. */
const failingIn = (run: CheckRun): string => {
  if (run.state === "skipped") return " (a check it needs failed)";
  return run.failedFiles?.length ? ` in ${filesWord(run.failedFiles.length)}` : "";
};

/** A Seen again line on the open incident, with the landings since the red run it last read. */
async function seenAgain(product: Product, gate: CheckGate, run: CheckRun, open: { id: string; ref: string }): Promise<string> {
  const k = run.failedFiles?.length ?? 0;
  const [before] = (await releaseRunsOf(product.id, { repo: gate.repo, check: gate.check }, "failed", 20)).filter((r) => r.id !== run.id && r.incident === open.ref);
  const since = before && before.sha !== run.sha ? await landingsBetween(product, gate.repo, before.sha, run.sha) : [];
  await appendTodoBody(null, open.id, `Seen again ${whenWords(run.endedAt ?? run.startedAt)} at ${short(run.sha)}: ${k ? filesWord(k) : "its report named no failing file"}; landings since: ${since.length ? since.join(", ") : "none read"}`);
  return open.ref;
}

/** A new incident for the red run: what ran, the failing tests, the output's tail, and the newest commit that passed. */
async function fileIncident(product: Product, gate: CheckGate, run: CheckRun, tests: readonly ReportedTest[]): Promise<string> {
  const failing = failingIn(run);
  const body = [
    `afk's release gate ran the whole ${gate.check} of ${gate.repo} at ${run.sha}, with no changed-paths list, as a \`check\` gate on a production step asks (AFK-11878), and it failed${failing}. Every production step that names the gate holds at this commit, and staging may take a newer build.`,
    `**The run:** ${run.id}, ${whenWords(run.startedAt)} to ${whenWords(run.endedAt ?? run.startedAt)}.`,
    failingTests(tests),
    // A check that printed nothing gives no tail, rather than an empty block.
    ...(run.output?.trim() ? [`**The tail of its output:**\n\n\`\`\`\n${tail(run.output, 3000)}\n\`\`\``] : []),
    await lastPassed(product, gate, run.sha),
    "A green run closes nothing: close this once the fix lands. A later red run while this is open adds a Seen again line here.",
  ].join("\n\n");
  // The title is the work, cut by Plan's row; the line says what is broken and where (AFK-12383).
  const title = fitOnPlan(`Fix whole ${gate.check} failing at `, gate.repo, ` ${short(run.sha)}${failing}`, (await todoPrefixFor(product.id)).prefix);
  const line = `whole ${gate.check} failed at ${gate.repo} ${short(run.sha)}${failing}, so the production steps it gates hold`;
  // The run names its incident in the filing's own transaction, so an open incident always has a run that finds it.
  const { todo } = await createTodoWith([product.id, title, { creator: "agent", part: "release_gate" }, body], async (t) => {
    await setTodoIncident({ kind: "platform" }, t.id, line);
    await markReleaseIncident(run.id, t.ref);
  });
  return todo.ref;
}

/** The incident's failing tests, up to `NAMED_TESTS` by file and name, the rest counted. */
function failingTests(tests: readonly ReportedTest[]): string {
  const failed = tests.filter((t) => t.state === "failed");
  if (!failed.length) return "**The failing tests:** its report named none, or it declares no report, so read the output's tail.";
  const named = failed.slice(0, NAMED_TESTS).map((t) => `- ${t.file ? `${t.file} › ` : ""}${t.name}${t.message ? `: ${t.message.slice(0, 200)}` : ""}`);
  if (failed.length > NAMED_TESTS) named.push(`- and ${failed.length - NAMED_TESTS} more`);
  return `**The failing tests:**\n${named.join("\n")}`;
}

/** The incident's line on the newest release commit whose whole check passed, and the landings since. */
async function lastPassed(product: Product, gate: CheckGate, sha: string): Promise<string> {
  const passed = await newestPassedBefore(product, gate, sha);
  if (!passed) return `**The newest release commit whose whole ${gate.check} passed:** none afk read before this one.`;
  const between = await landingsBetween(product, gate.repo, passed, sha);
  return `**The newest release commit whose whole ${gate.check} passed:** ${passed}. **The landings since:** ${between.length ? between.join(", ") : "none read"}.`;
}

/** The newest commit at which the check's release run passed and that `sha` descends from, or null. */
async function newestPassedBefore(product: Product, gate: CheckGate, sha: string): Promise<string | null> {
  const git = bareRepoPath(product.slug, gate.repo);
  for (const r of await releaseRunsOf(product.id, { repo: gate.repo, check: gate.check }, "passed", 20)) if (r.sha !== sha && (await isAncestor(git, r.sha, sha).catch(() => false))) return r.sha;
  return null;
}
