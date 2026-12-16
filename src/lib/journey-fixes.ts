import type { DeliveryChain } from "./domain/delivery-chains";
import type { OffMain } from "./close-on-main";
import { recordingFixLine } from "./domain/journeys";
import type { DeliveryTarget } from "./domain/releases";
import { journeysNamed } from "./journey-lines";
import { fitOnPlan } from "./title-cut";

/**
 * The words of a failed journey's fix todo (AFK-7101), store-free, so the
 * e2e board's seed writes the very words the journey recorder does. Both
 * kinds are upkeep, which Plan keeps out of the journey's item, and both
 * carry a tier from what the failure holds, under the Balance standard:
 *
 * - **tier 1** (a release that can't finish) where a production step reads
 *   the gate the failure breaks: `journeys-replayed` on the step after a
 *   staging step, for a round's refusal; `journeys-accepted` on a step on
 *   production, for a recording that failed. The recorder scores it so
 *   itself (`frontTierOne` in `journey-fix-todos.ts`).
 * - **tier 3** (a journey people use is broken on a build that may reach
 *   them) otherwise, left for the Delivery lead to score.
 *
 * A staging step keeps one open replay fix todo and a repo one recording fix
 * todo for main's recordings: a cause that fails every journey is one todo.
 */

const short = (sha: string) => sha.slice(0, 12);

/** The minute, as every dated line on a fix todo says it. */
export const utcMinute = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ") + " UTC";

/** A line's words from an error: its first line, backticks out, cut to 300. */
export const errorWords = (error: string | null | undefined) => (error ?? "").split("\n")[0].replace(/`/g, "'").slice(0, 300);

/** The line a staging step's replay fix todo names the step by. */
export function stagingFixLine(target: string): string {
  return `- **Staging replays:** ${target}`;
}

/** The line a repo's recording fix todo names the repo by. */
export function repoFixLine(repo: string): string {
  return `- **Main's recordings:** ${repo}`;
}

/** What a failure holds: its tier, the body's first line saying why, and the words a dated line carries. */
export interface FixHold {
  tier: 1 | 3;
  first: string;
  holds: string;
}

const TIER_1 = "**Tier 1 under the Balance standard, scored by afk's journey recorder:** a release that can't finish.";
const TIER_3 = "**Tier 3 under the Balance standard:** a journey people use is broken on a build that may reach them.";

/** What a round's refusal on `staging` holds, by whether the chain's step after it reads `journeys-replayed`. */
export function replayHoldOf(chain: Pick<DeliveryChain, "spec">, staging: string): FixHold {
  const i = chain.spec.steps.findIndex((s) => s.target === staging);
  const next = i >= 0 ? (chain.spec.steps[i + 1] ?? null) : null;
  if (next?.gates.some((g) => g.gate === "journeys-replayed")) {
    return {
      tier: 1,
      first: `${TIER_1} The step after ${staging}, ${next.target}, reads \`journeys-replayed\`, so production can't take a candidate a round on ${staging} refuses.`,
      holds: `production can't take it, since ${next.target} reads journeys-replayed`,
    };
  }
  const why = next ? `The step after ${staging}, ${next.target}, doesn't check \`journeys-replayed\`` : `No step follows ${staging} in its chain`;
  return {
    tier: 3,
    first: `${TIER_3} ${why}, so a refusal holds only ${staging}.`,
    holds: `it holds only ${staging}, since ${next ? `${next.target} doesn't check journeys-replayed` : `no step follows it`}`,
  };
}

/** Whether a target is on production: a rung of production or past it, or no place at all, as a chain from before places reads. */
const onProduction = (t: Pick<DeliveryTarget, "spec"> | undefined) => !t?.spec.place || t.spec.place.rung === "production" || t.spec.place.rung === "released";

/** What a failed recording of main holds, by whether a chain step on production reads `journeys-accepted`. */
export function recordingHoldOf(chains: readonly Pick<DeliveryChain, "spec">[], targets: readonly Pick<DeliveryTarget, "name" | "spec">[]): FixHold {
  const steps = chains.flatMap((c) => c.spec.steps).filter((s) => onProduction(targets.find((t) => t.name === s.target)));
  const reading = [...new Set(steps.filter((s) => s.gates.some((g) => g.gate === "journeys-accepted")).map((s) => s.target))];
  if (reading.length) {
    return {
      tier: 1,
      first: `${TIER_1} On production, ${reading.join(" and ")} ${reading.length === 1 ? "reads" : "read"} \`journeys-accepted\`, so production can't take a build until a person accepts a new recording of each journey below.`,
      holds: `production can't take a build, since ${reading.join(" and ")} ${reading.length === 1 ? "reads" : "read"} journeys-accepted`,
    };
  }
  const others = [...new Set(steps.map((s) => s.target))];
  const why = others.length ? `On production, ${others.join(" and ")} ${others.length === 1 ? "doesn't" : "don't"} check \`journeys-accepted\`` : "No step on production reads `journeys-accepted`";
  return { tier: 3, first: `${TIER_3} ${why}, so this holds no release.`, holds: "it holds no release" };
}

/** One journey's failures in a refused round, as its dated line names them. */
export interface RoundFailure {
  ref: string;
  /** Twice: the journey that refused the round; once, one that passed on its second attempt. */
  refused: boolean;
  failedStep: string | null;
  error: string | null;
}

/** What says a round's refusal is already on a fix todo: this one's line, or the per-journey line from before AFK-7101. */
export function roundMarks(staging: string, sha: string, round: number): string[] {
  return [`round ${round} on ${staging} refused \`${short(sha)}\``, `on ${staging} at \`${short(sha)}\`, round ${round}`];
}

/** A refused round's dated line: every journey that failed in it, with its step and error, what the refusal holds, and the open todos already on the fix. */
export function roundLine(at: Date, r: { staging: string; sha: string; round: number; hold: FixHold; failures: readonly RoundFailure[]; onIt: readonly string[] }): string {
  const each = r.failures.map(
    (f) => `${f.ref} failed ${f.refused ? "twice" : "once"} ${f.failedStep ? `at step ${f.failedStep}` : "before its first step"}: ${errorWords(f.error)}`,
  );
  return `- ${utcMinute(at)}: ${roundMarks(r.staging, r.sha, r.round)[0]}, and ${r.hold.holds}. ${each.join("; ")}.${r.onIt.length ? ` Already on it: ${r.onIt.join(", ")}.` : ""}`;
}

/** The line a passing round closes a replay fix todo with, where no Do on it holds work off main. */
export function passedLine(at: Date, staging: string, sha: string, round: number): string {
  return `- ${utcMinute(at)}: round ${round} on ${staging} passed every journey against \`${short(sha)}\`, so this closes as done.`;
}

/**
 * The line a passing round leaves on a replay fix todo whose Do holds work
 * off main (AFK-14238), naming each piece as `workOffMain` finds it: the
 * todo stays open for its Do to land the fix and close it.
 */
export function heldPassLine(at: Date, r: { staging: string; sha: string; round: number; off: readonly OffMain[] }): string {
  const each = r.off.map((o) =>
    o.unread
      ? `${o.repo}'s main can't be read, so whether the fix landed can't be told`
      : o.branch
      ? `${o.branch} is on afk's remote in ${o.repo} and main doesn't carry it`
      : `afk's remote refused a push to ${o.refused!.ref} in ${o.repo} at ${o.refused!.at}, and nothing from this todo has landed there since`,
  );
  return `- ${utcMinute(at)}: round ${r.round} on ${r.staging} passed every journey against \`${short(r.sha)}\`, but ${each.join("; ")}, so this stays open for its Do to land the fix and close it.`;
}

/** The done-when criteria naming these journeys, so a landing of the fix records each again. */
export function fixCriteria(done: string, refs: readonly string[]): string {
  return `1. ${done}\nJourney: ${refs.join(", ")}`;
}

/** Criteria with `ref` on their `Journey:` line too; as they were where it already is. */
export function withJourney(criteria: string | null, ref: string): string {
  if (!criteria?.trim()) return `Journey: ${ref}`;
  if (journeysNamed(criteria, [ref]).length) return criteria;
  const lines = criteria.split("\n");
  const at = lines.findIndex((l) => /^\s*(?:\d+[.)]\s*)?journey\s*:/i.test(l));
  if (at < 0) return `${criteria.trimEnd()}\nJourney: ${ref}`;
  lines[at] = `${lines[at].trimEnd()}, ${ref}`;
  return lines.join("\n");
}

/** What a new fix todo is filed with. */
export interface FixFiling {
  title: string;
  body: string;
  criteria: string;
}

/** A staging step's replay fix todo, as its first refused round files it. */
export function replayFixFiling(r: { staging: string; journey: { ref: string; title: string }; hold: FixHold; line: string; prefix: string }): FixFiling {
  const done = `A round on ${r.staging} passes every journey.`;
  return {
    title: fitOnPlan("Fix “", r.journey.title, `” failing its round on ${r.staging}`, r.prefix),
    body: [
      r.hold.first,
      "",
      `Filed by afk's journey replays on staging (AFK-5510, AFK-7101): a journey failed twice at one step in a round on ${r.staging}, so that round refused its candidate. This todo keeps every refusal on ${r.staging}: each refused round adds a dated line below, naming each journey that failed with its step and error, and the open todos already on the fix. A Do that finds two causes splits it. A round on ${r.staging} in which every journey passes closes it, unless a Do on it still holds its fix off main: then the Do closes it once the fix lands.`,
      "",
      stagingFixLine(r.staging),
      "",
      `**Done when** ${done[0].toLowerCase()}${done.slice(1)}`,
      "",
      "**Refusals**",
      r.line,
    ].join("\n"),
    criteria: fixCriteria(done, [r.journey.ref]),
  };
}

/** A recording's dated line on its repo's fix todo. */
export function recordingLine(at: Date, r: { ref: string; sha: string; failedStep: string | null; error: string }): string {
  return `- ${utcMinute(at)}: ${r.ref} at \`${short(r.sha)}\`${r.failedStep ? `, step ${r.failedStep}` : ""}: ${errorWords(r.error)}`;
}

/** A repo's recording fix todo, as its first failed recording of main files it. */
export function recordingFixFiling(r: { repo: string; journey: { ref: string; title: string }; hold: FixHold; line: string; prefix: string }): FixFiling {
  return {
    title: fitOnPlan("Fix “", r.journey.title, `” failing its recording on ${r.repo}'s main`, r.prefix),
    body: [
      r.hold.first,
      "",
      `Filed by afk's journey recorder (AFK-1861, AFK-7101): a slow run of a journey on ${r.repo}'s main failed, so it has no new recording for a person to accept. This todo keeps every failed recording of ${r.repo}'s main: each adds a dated line below, and a journey not yet named here adds its line too. A Do that finds two causes splits it. Each journey records again once a landing changes it, as landing this todo does, and once every journey named here has recorded again it closes.`,
      "",
      repoFixLine(r.repo),
      recordingFixLine(r.journey.ref),
      "",
      "**Done when** every journey named here records again.",
      "",
      "**Failures**",
      r.line,
    ].join("\n"),
    criteria: fixCriteria("Every journey named here records again.", [r.journey.ref]),
  };
}

/** The journeys a recording fix todo names, by its `recordingFixLine`s, in the order it names them. */
export function recordingFixRefs(body: string): string[] {
  const prefix = recordingFixLine("");
  return [...new Set(body.split("\n").filter((l) => l.startsWith(prefix)).map((l) => l.slice(prefix.length).trim()).filter(Boolean))];
}

/** The line a recording fix todo closes with. */
export function recordedLine(at: Date, refs: readonly string[]): string {
  return `- ${utcMinute(at)}: ${refs.join(", ")} ${refs.length === 1 ? "has" : "have"} recorded again on main, so this closes as done.`;
}
