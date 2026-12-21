import type { ReleaseGate } from "./domain/releases";
import type { EvidenceItem } from "./domain/declared-tools";
import { approvalMark, yourWords } from "./approval-words";
import { checkShort, checkUnderWay } from "./delivery/release-check-lines";
import { LOST_ONCE } from "./delivery/replay-lost";
import { slowReplayShort } from "./replay-step-words";

/** A chain step's evidence as gates: what is met, under way, not yet, or held on a person. */
export function evidenceGates(evidence: EvidenceItem[]): ReleaseGate[] {
  return evidence.filter(shownEvidence).map(gateOf);
}

/** Checks run from what the step runs, and having come from the workshop is the path itself. */
export const shownEvidence = (e: EvidenceItem) => !(e.key === "checks" || (e.met && (e.key === "step" || e.key === "rollback")));

export function gateOf(read: EvidenceItem): ReleaseGate {
  const e = yourWords(read);
  const detail = e.override ? `${e.label} (overridden by ${e.override.by}: ${e.override.reason})` : e.label;
  const label = `${shortLabel(e)}${e.override ? ` (overridden by ${e.override.by})` : ""}`;
  const mark = e.met ? "met" : underWay(e) ? "under-way" : "not-yet";
  return { key: e.key, label, detail: detail === label ? null : detail, mark, ...(!e.met && e.overridable ? { overridable: true } : {}), ...approvalMark(e) };
}

/** Whether an unmet line reads as under way: one of `UNDER_WAY`'s gates reading what it does while it moves. */
function underWay(e: EvidenceItem): boolean {
  return UNDER_WAY.some(([of, reads]) => of(e.key) && reads(e.label));
}

/** The gates whose unmet line can read as under way, by key, and the reading that says so. */
const UNDER_WAY: readonly [(key: string) => boolean, (label: string) => boolean][] = [
  // A gate counting time down.
  [(k) => COUNTING_KEYS.has(k) || /^(soak|no-eval):/.test(k), (l) => /to go$/.test(l)],
  // A range's review reading.
  [(k) => k === "range", (l) => /is reading/.test(l)],
  // Journeys replaying against the build, or replaying a lost one again.
  [(k) => k === "journeys-replayed", (l) => / replaying (against|on) /.test(l) || LOST_ONCE.test(l)],
  // A whole check running, or waiting for room (AFK-11878); a red one is not yet, with its Override.
  [(k) => k.startsWith("check:"), checkUnderWay],
];

/** The gates that count time down by their own keys. */
const COUNTING_KEYS: ReadonlySet<string> = new Set(["soak", "watch", "targets", "targets:watch", "watched"]);

/** A soak line's label once afk soaked the candidate again from a start. */
const SOAKED_AGAIN = /soaked it again from/;

/** Each soak line's short label once afk soaked the candidate again, or is to (AFK-12235), by its key and its label, first match wins: it says so, since on a phone it is all that shows. */
const SOAKED_AGAIN_SHORT: readonly [key: string, reads: (label: string, met: boolean) => boolean, short: string][] = [
  ["soak:targets", (l) => /; afk soaks it again once/.test(l), "targets: crossed, soaked again next"],
  ["soak:targets", (l, met) => met && SOAKED_AGAIN.test(l), "targets: within since soaked again"],
  ["soak:targets", (l) => /crossed the register's targets again/.test(l), "targets: crossed again, staging free"],
  ["soak:targets", (l) => SOAKED_AGAIN.test(l), "targets: soaked again, no reading yet"],
  ["soak:probes", (l) => SOAKED_AGAIN.test(l) && / not read since /.test(l), "probes: not read since soaked again"],
];

/** A soak line's short label after a re-soak, from `SOAKED_AGAIN_SHORT`; null for any other line. */
function soakedAgainShort(e: EvidenceItem): string | null {
  return SOAKED_AGAIN_SHORT.find(([key, reads]) => key === e.key && reads(e.label, e.met))?.[2] ?? null;
}

/** The floor's short label: the policy's soak, or a place's own (AFK-5515), counting again after a re-soak (AFK-12235), or with time in its maintenance window aside (AFK-12236). */
function floorShort(l: string): string {
  const m = /soaked (.+?) of the policy's (.+?)(:|$)/.exec(l);
  if (m) return `soak: ${m[1]} of ${m[2]}`;
  const again = /soaked again on (\S+) (.+?) of its floor (.+?),/.exec(l);
  if (again) return `soak again: ${again[2]} of ${again[3]} on ${again[1]}`;
  const floor = /soaked (.+?) on (\S+) of its floor (.+?)(?:, not counting (.+?) in its maintenance window)?(?::|$)/.exec(l);
  if (floor) return `soak: ${floor[1]} of ${floor[3]} on ${floor[2]}${floor[4] ? `, ${floor[4]} window aside` : ""}`;
  return /hasn't reached/.test(l) ? "soak: not there yet" : "soak: can't be judged";
}

/** A place's own `soak:targets` line in a few words, saying the hours a maintenance window set aside where it is met (AFK-12236). */
function soakTargetsShort(l: string, met: boolean): string {
  const aside = /, ([^,]+?) set aside for its maintenance window/.exec(l);
  if (met) return `targets: within over the soak${aside ? `, ${aside[1]} set aside` : ""}`;
  return /crossed/.test(l) ? "targets: crossed in the soak" : /nothing signed/.test(l) ? "targets: no signed targets" : "targets: no reading of the soak";
}

/**
 * One of a place's own soak lines (AFK-5515, `soak.ts`) in a few words:
 * a count as far as it has got, a reading as it stands, or why it holds.
 */
function soakShort(e: EvidenceItem): string {
  const l = e.label;
  const word = l.slice(0, l.indexOf(":"));
  if (!e.met) {
    if (/isn't a staging place/.test(l)) return `${word}: not on staging`;
    if (/hasn't reached/.test(l)) return `${word}: not there yet`;
    if (/declares? no \.afk\/load\.yaml/.test(l)) return `${word}: no load command`;
    if (/printed no `afk-soak/.test(l)) return `${word}: missing`;
    if (/ refused it/.test(l)) return `${word}: a round refused it`;
    if (/ yet$/.test(l)) return `${word}: no reading yet`;
  }
  if (e.key === "soak:targets") return soakTargetsShort(l, e.met);
  const short = l.replace(/: [^:]+ to go$/, "").replace(/ on [a-z0-9][a-z0-9._-]*/i, "").replace(/, [^,]+? set aside for its maintenance window/, "");
  return short.length > 60 ? `${short.slice(0, 57)}…` : short;
}

/** The published gate's reading in a few words (AFK-12419): the public commit, or not yet. */
function publishedShort(e: EvidenceItem): string {
  const m = / as ([0-9a-f]{7,})$/.exec(e.label);
  if (e.met) return m ? `published: as ${m[1]}` : "published: nothing to wait for";
  return /yet$/.test(e.label) ? "published: not yet" : "published: can't be read";
}

/** A gate's reading in a few words, from the line `judgeChain` writes. */
function shortLabel(e: EvidenceItem): string {
  const l = e.label;
  const tool = e.key.startsWith("tool:") ? e.key.slice(5).split("@")[0] : null;
  switch (true) {
    case e.key === "step":
      return l.replace(/:.*$/, "");
    case e.key === "soak":
      return floorShort(l);
    case e.key.startsWith("soak:"):
      return soakedAgainShort(e) ?? soakShort(e);
    case e.key.startsWith("check:"):
      return checkShort(l);
    case e.key === "watch": {
      const m = /: (.+) to go$/.exec(l);
      return e.met ? "watch: over" : m ? `watch: ${m[1]} to go` : "watch: can't be judged";
    }
    case e.key === "targets" || e.key === "targets:watch": {
      const half = e.key === "targets" ? "soak" : "watch";
      const m = /: (.+) to go$/.exec(l);
      if (e.met) return /no watch open/.test(l) ? "targets: no watch open" : `targets: within over the ${half}`;
      if (m) return `targets: within, ${m[1]} to go`;
      if (/crossed the register's targets/.test(l)) return `targets: crossed in the ${half}`;
      if (/names no (soak|watch):/.test(l)) return `targets: the policy names no ${half}:`;
      if (/nothing signed/.test(l)) return "targets: no signed targets";
      return /no readings|hasn't run|hasn't reached|runs no code/.test(l) ? `targets: no reading of the ${half}` : "targets: can't be judged";
    }
    case e.key === "published":
      return publishedShort(e);
    case e.key === "watched": {
      const m = /: (.+) to go$/.exec(l);
      if (e.met) return "watched: over, within";
      if (m) return `watched: within, ${m[1]} to go`;
      if (/crossed the register's targets/.test(l)) return "watched: crossed in the watch";
      if (/cut short/.test(l)) return "watched: cut short";
      if (/hasn't reached/.test(l)) return "watched: not taken there yet";
      return /no readings|can't be read/.test(l) ? "watched: no reading of the watch" : "watched: can't be judged";
    }
    case e.key === "window":
      return e.met ? "window: open" : /next opens \d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(l) ? `window: opens ${l.replace(/^[\s\S]*?next opens (\d{4}-\d\d-\d\d)[T ](\d\d:\d\d)[\s\S]*$/, "$1 $2 UTC")}` : /names no window/.test(l) ? "window: none named" : "window: closed";
    case e.key === "verified": {
      if (!e.met) return /names no range review/.test(l) ? "verified: some need a range review this step doesn't name" : "verified: can't be read";
      const n = (r: RegExp) => Number(r.exec(l)?.[1] ?? 0);
      // The reading counts every commit the range review reads in its one last figure (AFK-2916), and *all*
      // is judged on its words: the Do part alone, counting two or more, so a part this can't read never sums up as all.
      if (/: nothing to verify$/.test(l)) return "verified: nothing to verify";
      const alone = /: (\d+) verified at (?:its|their) Do$/.exec(l);
      if (alone) return alone[1] === "1" ? "verified: 1 at its Do" : "verified: all at their Do";
      // "N the lander's export" and "N the lander's regeneration" with no verb are the words of a delivery evaluated before AFK-2916.
      const [atDo, exported, roles, left, regenerated] = [/(\d+) verified at/, /(\d+) (?:(?:is|are) )?the lander's export/, /(\d+) passed by the roles/, /(\d+) read by the range review/, /(\d+) the lander's regeneration/].map(n);
      const leftAll = left + regenerated;
      const parts = [atDo ? `${atDo} at ${atDo === 1 ? "its" : "their"} Do` : "", exported ? `${exported} ${exported === 1 ? "is" : "are"} the store's export` : "", roles ? `${roles} by the roles` : "", leftAll ? `${leftAll} left for the range review` : ""].filter(Boolean);
      if (parts.length === 0) return "verified: can't be read";
      return `verified: ${parts.join(", ")}`;
    }
    case e.key === "range": {
      if (e.met) return /nothing to review/.test(l) ? "range review: nothing to review" : "range review: passed";
      if (/is reading/.test(l)) return "range review: reading";
      const m = /failed .* with (\d+) finding/.exec(l);
      if (m) return `range review: failed, ${m[1]} finding${m[1] === "1" ? "" : "s"}`;
      return /no release Verify has read/.test(l) ? "range review: not asked for yet" : "range review: can't be read";
    }
    case e.key === "journeys-accepted": {
      if (e.met) return "journeys accepted: all";
      if (/no complete journey yet/.test(l)) return "journeys accepted: no complete journey yet";
      const m = /: (\d+) of /.exec(l);
      // One journey whose new recording failed, waits or is recording has nothing waiting on a person (AFK-5906).
      if (m?.[1] === "1" && /so there is nothing to accept yet/.test(l)) return "journeys accepted: nothing to accept yet";
      return m ? `journeys accepted: ${m[1]} waiting` : "journeys accepted: can't be judged";
    }
    case e.key === "journeys-replayed": {
      if (e.met) return "journeys replayed: passed";
      if (/no complete journey yet/.test(l)) return "journeys replayed: no complete journey yet";
      // A step over the Q2 target (AFK-4637): its journey, number, time and the target.
      const slow = /: (\S+?)'s step (\d+)\. .* took (\d[\d.,]* m?s) on .* over the (\d[\d.,]* m?s) Q2 target/.exec(l);
      if (slow) return slowReplayShort(slow[1], slow[2], slow[3], slow[4]);
      // Rounds on a staging place (AFK-5510), as `roundsItem` words them.
      const twice = /: (\S+) failed twice in round \d+ on (\S+)/.exec(l);
      if (twice) return `journeys replayed: ${twice[1]} failed twice on ${twice[2]}`;
      const round = /: round (\d+) (?:replaying )?on (\S+)(?: (couldn't run))?/.exec(l);
      if (round) return round[3] ? `journeys replayed: round ${round[1]} couldn't run on ${round[2]}` : `journeys replayed: round ${round[1]} replaying on ${round[2]}`;
      const none = /: no round yet on (\S+)/.exec(l);
      if (none) return `journeys replayed: no round yet on ${none[1]}`;
      const nowhere = /: (\S+)'s place names no URL/.exec(l);
      if (nowhere) return `journeys replayed: ${nowhere[1]} names no URL`;
      if (/run only from a hub's cell/.test(l)) return "journeys replayed: rounds run only from a hub";
      // A replay its cell lost once, running again (AFK-6522).
      const again = LOST_ONCE.exec(l);
      if (again) return `journeys replayed: lost once, runs again at ${again[1]}`;
      const failed = /: (\S+) failed on (.+?)(?: at step (\d+)\.|, before| *:|$)/.exec(l);
      if (failed) return `journeys replayed: ${failed[1]} failed on ${failed[2]}${failed[3] ? ` at step ${failed[3]}` : ""}`;
      if (/ replaying against /.test(l)) return "journeys replayed: replaying";
      return /no replay yet/.test(l) ? "journeys replayed: no replay yet" : "journeys replayed: can't be judged";
    }
    case e.key.startsWith("floor:"):
      return e.met ? "floor: the App Store sells a build it accepts" : /can't be judged|can't be read|isn't in/.test(l) ? "floor: can't be judged" : "floor: above the build on sale";
    case tool !== null:
      return e.met ? `${tool}: passed` : `${tool}: no passing call yet`;
    case e.key.startsWith("hosted:"):
      return l.length > 60 ? `${l.slice(0, 57)}…` : l;
    // Staging's proof (AFK-9439), as row W1 of AFK-9415's plan labels it; its reading says how many changes.
    case e.key.startsWith("shown:"):
      return `shown on ${e.key.slice("shown:".length)}`;
    // A step's `changes` gate (AFK-9593), worded by `yourWords`: the change it names for a person's approval, its place left to the line under it.
    case e.key === "changes":
      return l.replace(/^(your approval: \S+) in .*$/, "$1");
    // The ops manager's reads before confirming (AFK-9442), labelled as row W1 of AFK-9415's plan labels a gate: the alert it names, whole.
    case e.key === "alerts": {
      if (e.met) return "alerts: quiet";
      const one = /^(.+) reads bad(?: since .*)?$/.exec(l);
      if (one) return `alert: ${one[1]}`;
      const many = /^(\d+) of \d+ alert groups read bad$/.exec(l);
      if (many) return `alerts: ${many[1]} read bad`;
      return /^no reading yet/.test(l) ? "alerts: no reading yet" : "alerts: can't be read";
    }
    case e.key.startsWith("no-eval:"): {
      const quiet = /^no eval in (.+) for \S+$/.exec(l);
      if (e.met) return quiet ? `no eval in ${quiet[1]}` : "no eval: quiet";
      const ran = /^an eval ran in (.+) \S+ ago: (\S+) to go$/.exec(l);
      if (ran) return `eval in ${ran[1]}: ${ran[2]} to go`;
      const runs = /^an eval runs in (.+)$/.exec(l);
      if (runs) return `eval running in ${runs[1]}`;
      return /no such cell/.test(l) ? "no eval: no such cell" : "no eval: can't be read";
    }
    default:
      return l.length > 60 ? `${l.slice(0, 57)}…` : l;
  }
}
