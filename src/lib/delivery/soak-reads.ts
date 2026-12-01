import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { declarationsAt, declaredIn } from "../journey-changes";
import { buildPlaces } from "./journeys-gates";
import { LOAD_PATH, parseLoad, type LoadFile } from "../load-spec";
import { journeysOnProduct } from "../store/bound/journeys";
import { roundRows } from "../store/bound/journey-replays";
import { getDeclaredTool } from "../store/bound/tools";
import { targetRepo } from "./target-repo";
import { run as runGit, tool as toolOf } from "./exec";
import { allFull, keptGit } from "./git-kept";
import { AFK_ROLLBACK_JOB as AFK_JOB } from "./gate";
import { judgeRounds, type Round, type RoundJourney } from "./rounds";

/**
 * What a staging place's rounds and soak are read from (AFK-5510, AFK-5515):
 * the complete journeys a version declares, its rounds there, its load file
 * and whether afk may call a restart tool there. Reads only, so the soak's
 * world (`soak-world.ts`) and the judgement above it reach none of what runs
 * a round, a load or a restart (`staging-rounds.ts`, `soak-runs.ts`).
 */

const short = (sha: string) => sha.slice(0, 7);

const g = globalThis as unknown as { __afkRoundBuildsV1?: Map<string, RoundJourney[]> };
const builds = (g.__afkRoundBuildsV1 ??= new Map());
const KEEP_MAX = 200;

/** The complete journeys a candidate's build declares, read from git once per staging target and version. */
export async function journeysOf(product: Product, staging: DeliveryTarget, version: string): Promise<RoundJourney[] | null> {
  const key = `${product.id}:${staging.name}:${version}`;
  const had = builds.get(key);
  if (had) return had;
  const repo = targetRepo(staging);
  const places = await buildPlaces({ product, repo, git: bareRepoPath(product.slug, repo), version, target: staging });
  if (typeof places === "string") return null;
  const complete = new Map((await journeysOnProduct(product.id)).filter((j) => j.state === "complete").map((j) => [j.ref, j]));
  const out: RoundJourney[] = [];
  for (const place of places) {
    const at = await declarationsAt(place.bare, place.sha);
    // A commit afk's copy lacks may arrive: read it again next tick.
    if (at.state === "unread") return null;
    for (const decl of declaredIn(at)) {
      const j = complete.get(decl.ref);
      if (!j || out.some((x) => x.journeyId === j.id)) continue;
      out.push({ journeyId: j.id, ref: j.ref, repo: place.repo, sha: place.sha, onCopy: decl.onCopy });
    }
  }
  builds.set(key, out);
  if (builds.size > KEEP_MAX) builds.delete(builds.keys().next().value!);
  return out;
}

/** A version's rounds on a staging target, with how many complete journeys they judge; null where its build can't be read yet. What the soak's rounds line reads (AFK-5515). */
export async function roundsFor(product: Product, staging: DeliveryTarget, version: string): Promise<{ journeys: number; rounds: Round[] } | null> {
  const journeys = await journeysOf(product, staging, version);
  if (!journeys) return null;
  const rows = await roundRows(staging.name, journeys.map((j) => j.journeyId), [...new Set(journeys.map((j) => j.sha))]);
  return { journeys: journeys.length, rounds: judgeRounds(journeys, rows) };
}

/** A file at a commit of a bare repo, or null where it has none; kept for good at a full commit (AFK-10005). */
export async function show(bare: string, sha: string, file: string): Promise<string | null> {
  const args = ["show", `${sha}:${file}`];
  const r = allFull(sha) ? await keptGit(bare, args, { timeout: 30_000 }) : await runGit(toolOf("git"), args, { cwd: bare, timeout: 30_000 });
  return r.ok ? r.stdout : null;
}

/** Where the version's load file is: the repo and commit that declare it, and the file; or why it runs no load. */
export type LoadAt = { repo: string; bare: string; sha: string; file: LoadFile } | { why: string };

/** The version's load command, read from the first commit the build runs that declares `.afk/load.yaml`. */
export async function loadFileOf(product: Product, place: DeliveryTarget, version: string): Promise<LoadAt> {
  const repo = targetRepo(place);
  const places = await buildPlaces({ product, repo, git: bareRepoPath(product.slug, repo), version, target: place });
  if (typeof places === "string") return { why: `the code ${short(version)} runs can't be read, so its load command can't be either: ${places}` };
  for (const p of places) {
    const text = await show(p.bare, p.sha, LOAD_PATH);
    if (text === null) continue;
    try {
      return { repo: p.repo, bare: p.bare, sha: p.sha, file: parseLoad(text) };
    } catch (e) {
      return { why: `${p.repo} at ${short(p.sha)}: ${(e as Error).message}` };
    }
  }
  return { why: `${places.map((p) => `${p.repo} at ${short(p.sha)}`).join(" and ")} declare${places.length === 1 ? "s" : ""} no ${LOAD_PATH}, so nothing loads ${place.name}` };
}

/** Why afk can't call `tool` on `place` for a restart, or null where it can. */
export async function restartRefusal(productId: string, place: string, tool: string): Promise<string | null> {
  const declared = await getDeclaredTool(productId, tool);
  if (!declared) return `${tool} is no declared tool of the product, so afk can't restart ${place} with it`;
  const step = declared.spec.steps.find((s) => s.step === place);
  if (!step) return `${tool} isn't declared on ${place} (it targets ${declared.spec.steps.map((s) => s.step).join(", ") || "nothing"}), so afk can't restart it with it`;
  if (!step.jobs.includes(AFK_JOB)) return `${tool}'s jobs on ${place} are ${step.jobs.join(", ")}, without ${AFK_JOB}, so afk itself can't call it; set_tool adds ${AFK_JOB} on the user's card`;
  return null;
}
