import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { checkRunsOfLanding, listLandings } from "../store/bound/landings";
import type { EnvironmentDeclaration } from "../domain/chrome-status";
import type { Product } from "../domain/products";
import type { RepoLandingSummary } from "../domain/releases";
import { declaredEnvironment } from "./declared";
import { AFK_TODO_FORMAT, todoOfTrailer } from "../commit-todo";
import { checkLabel } from "../check-column";
import { ownRuns } from "../landing-attempts";

const exec = promisify(execFile);

/**
 * What the product page reads about environments (AFK-637): the declaration
 * on the product's detail, each environment as a Releases place header draws
 * it (AFK-1661), and each repo's last landing for its line on Repos.
 */

export async function environmentDeclaration(product: Product): Promise<EnvironmentDeclaration | null> {
  const d = await declaredEnvironment(product);
  if (!d) return null;
  return {
    repo: d.repo.name,
    kind: d.spec?.kind ?? null,
    error: d.error,
  };
}

type CommitLine = { subject: string; todo: string | null };

/**
 * What git has said of each full commit's subject and trailer (AFK-2270):
 * a commit never changes, so a look at the environments asks git once per
 * commit while the server runs. On `globalThis`, as `verdicts.ts`'s ancestry is.
 */
const subjects = ((globalThis as unknown as { __afkCommitLines?: Map<string, CommitLine> }).__afkCommitLines ??= new Map());
const MAX_SUBJECTS = 1_000;
const FULL_SHA = /^[0-9a-f]{40}$/;
/**
 * When git last failed to read a commit (AFK-3981, rule 2.14): a failed read
 * stands a minute, so a look forks at most once a minute for a commit git can't read.
 */
const unread = ((globalThis as unknown as { __afkCommitUnread?: Map<string, number> }).__afkCommitUnread ??= new Map());
const UNREAD_MS = 60_000;

/** A commit's subject and the todo its `Afk-Todo` trailer names, read from a checkout. */
export async function commitOf(cwd: string, sha: string, now = Date.now()): Promise<CommitLine | null> {
  const key = `${cwd}\n${sha}`;
  const known = subjects.get(key);
  if (known) return known;
  const failed = unread.get(key);
  if (failed !== undefined && now - failed < UNREAD_MS) return null;
  try {
    const { stdout } = await exec("git", ["log", "-1", `--format=%s%x1f${AFK_TODO_FORMAT}`, sha], { cwd, timeout: 5000 });
    const [subject, todo] = stdout.trim().split("\x1f");
    const line = { subject: subject ?? "", todo: todoOfTrailer(todo) };
    if (FULL_SHA.test(sha)) {
      if (subjects.size >= MAX_SUBJECTS) subjects.delete(subjects.keys().next().value!);
      subjects.set(key, line);
    }
    unread.delete(key);
    return line;
  } catch {
    unread.delete(key);
    if (unread.size >= MAX_SUBJECTS) unread.delete(unread.keys().next().value!);
    unread.set(key, now);
    return null;
  }
}

/** Each repo's last landing and the checks of the attempt it ended on, keyed by repo name; absent where it has none. */
export async function lastLandings(product: Product): Promise<Record<string, RepoLandingSummary>> {
  const out: Record<string, RepoLandingSummary> = {};
  for (const repo of product.repos) {
    // The last that ran: a queued or running one says nothing yet about its checks.
    const landing = (await listLandings(product.id, repo.name, 5)).find((l) => l.state !== "queued" && l.state !== "running" && l.state !== "nothing");
    if (!landing) continue;
    // Its last attempt's runs alone (AFK-8241): an attempt set aside ran on a base that moved, and is left out.
    const checks = ownRuns(landing, await checkRunsOfLanding(landing.id));
    out[repo.name] = {
      landingId: landing.id,
      state: landing.state,
      at: landing.endedAt ?? landing.createdAt,
      sha: landing.landedSha,
      checks: checks.map((c) => ({ name: checkLabel(c), state: c.state, output: c.state === "passed" ? null : c.output })),
    };
  }
  return out;
}
