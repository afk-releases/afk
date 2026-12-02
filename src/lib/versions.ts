import type { VersionDelivery } from "./domain/declared-tools";
import type { ReleaseBuildLine } from "./domain/delivery-chains";
import { isHeldPromotion } from "./afk-jobs";
import { targetRepo } from "./delivery/target-repo";
import type { AlsoTaken, DeliveryTarget, PlaceRung, VersionGroup, VersionRow, VersionRung, VersionRungName, VersionTone } from "./domain/releases";

/* ---------------------------------------------------------------------------
 * Releases by version (AFK-5513, part 9 of AFK-5244's plan): how far each
 * version of a group has climbed, built from what the store holds and
 * nothing else, so a test can hand it any world.
 *
 * **A version** is, in the group the release train promotes through (afk's
 * on a hub), a release: each build of its repo's main the train made that a
 * delivery to one of the group's places carried, in any state but
 * superseded, withdrawn (AFK-12493) or interrupted (AFK-12339), so a build no such delivery carried
 * is no row, and its todos count toward the release that carries them. In
 * any other group it is each commit a delivery to one of its placed targets
 * carried. A delivery carries the commit its target's pin names where the
 * target runs another repo's code (`carried`, read by the caller), else its
 * own.
 *
 * **A rung** reads the deliveries of that version to the group's places on
 * it: running is under way, evaluated waits on its gates or on what
 * `waitOf` reads from the records, refused, declined or failed is refused,
 * delivered is reached. A place that reached a version and then took one
 * it ran before was rolled back from it, and the delivery
 * that did it says why; one that took a newer one replaced it. A rung the
 * group has no place on is absent, as released is for afk until part 9 of
 * the plan's release channel makes it. In the train's group, only the
 * targets that run the release are its places (`runsRelease`, AFK-9450).
 *
 * **What a place takes with a version** (`alsoTakes`, AFK-12339): where a
 * place took it or waits to take it, the versions newer than the one the
 * place ran before it (or runs now, where it waits) and older than it,
 * which that place never ran.
 *
 * **The list** keeps 14 days, and at least the newest 10.
 * ------------------------------------------------------------------------- */

const PLACE_RUNGS: PlaceRung[] = ["staging", "production", "released"];

/** How long the list reaches back, and how many it keeps whatever their age. */
export const VERSIONS_DAYS = 14;
export const VERSIONS_AT_LEAST = 10;

const DAY_MS = 24 * 60 * 60 * 1000;

/** A commit of one repo. */
export interface Carried {
  repo: string;
  sha: string;
}

/** The group the release train promotes through: its target, that target's group, and the repo its builds are of. */
export interface TrainGroup {
  target: string;
  group: string;
  repo: string;
}

/** What a version row reads of a delivery: no change set, text or evidence (AFK-6186). */
export type Delivered = Omit<VersionDelivery, "changed">;

export interface VersionWorld {
  now: Date;
  /** The product's targets: those declaring a place make the groups. */
  targets: DeliveryTarget[];
  /** The product's recent deliveries, any order. */
  deliveries: Delivered[];
  /** The train's builds, any order: empty where there is no train. */
  builds: ReleaseBuildLine[];
  train: TrainGroup | null;
  /** The commit each delivery carries, by its id; one absent carries its own version of its target's repo. */
  carried: Map<string, Carried>;
  /** How many todos each version carries since the one before it, by `<repo>@<sha>`. */
  carries: Map<string, number | null>;
  /** When each commit landed on its repo's main, by `<repo>@<sha>`. */
  landedAt: Map<string, string>;
  /** The verdicts still open on the product's deliveries (AFK-9690): a widen waits on a person's Accept of its amendment. */
  verdicts: OpenVerdict[];
  /** The Deliveries stored in a person's Inbox, by target and version. */
  cards: { target: string; version: string }[];
}

/** A role's verdict a delivery waits on, as `delivery_verdicts` holds it. */
export interface OpenVerdict {
  deliveryId: string;
  judge: "security_lead" | "ops_manager";
  widen: boolean;
}

export const versionKey = (repo: string, sha: string) => `${repo}@${sha}`;
export const short = (sha: string) => sha.slice(0, 7);

/** Whether two commits, either abbreviated, are one. */
export function sameCommit(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.startsWith(b) || b.startsWith(a);
}

/** The group names of a product's places, in the order their targets first name them. */
export function groupNames(targets: DeliveryTarget[]): string[] {
  const out: string[] = [];
  for (const t of targets) {
    const g = t.spec.place?.group;
    if (g && !out.includes(g)) out.push(g);
  }
  return out;
}

/** What a delivery carries: the pinned commit the caller read, else its own version of its target's repo. */
function carriedBy(world: VersionWorld, d: Delivered, byName: Map<string, DeliveryTarget>): Carried | null {
  const pinned = world.carried.get(d.id);
  if (pinned) return pinned;
  const t = byName.get(d.target);
  return t ? { repo: targetRepo(t), sha: d.version } : null;
}

/**
 * Whether a target runs the train's release (AFK-9450): the train's own
 * target, or one taking its release from it (`release.from`, as stg-hub
 * does from hub), or a registry target copying the release its release
 * file names (AFK-12419, `from`, as ghcr does from hub). A fence, a bundle
 * or a Terraform root pins the same build only for its scripts, so it never
 * moves a build's rung.
 */
function runsRelease(t: DeliveryTarget, train: TrainGroup): boolean {
  if (t.name === train.target) return true;
  if (t.spec.kind === "registry") return t.spec.from === train.target;
  return t.spec.kind === "helm" && t.spec.release?.from === train.target;
}

const finishedAt = (d: Delivered) => d.finishedAt ?? d.confirmedAt ?? d.createdAt;
const firstLine = (s: string | null | undefined) => (s ?? "").split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 160) ?? null;

/** Why a delivery was refused, declined or failed, in a line. */
function whyRefused(d: Delivered): string | null {
  if (d.state === "declined") return "declined in the Inbox";
  // A failed delivery reads Refused as the others do, so its line says it failed (AFK-12340).
  if (d.state === "failed") return `its delivery failed${firstLine(d.output) ? `: ${firstLine(d.output)}` : ""}`;
  return firstLine(d.judgement) ?? "refused";
}

const JUDGE_VERDICT = { security_lead: "the Security lead's verdict", ops_manager: "the ops manager's verdict" } as const;

/**
 * What an evaluated delivery waits on, from the records that hold each wait
 * (AFK-9690), as the words after "Waits": a role's open verdict (row W2 of
 * AFK-9415's plan), then the Delivery stored for a person, or a widen's
 * amendment, then afk's promotion held for a person until the ops manager
 * asks for approval. Null where it waits on its gates alone.
 */
export function waitOf(world: Pick<VersionWorld, "verdicts" | "cards">, d: Delivered): string | null {
  const open = world.verdicts.filter((v) => v.deliveryId === d.id);
  const judges = (["security_lead", "ops_manager"] as const).filter((j) => open.some((v) => !v.widen && v.judge === j));
  if (judges.length) return `on ${judges.map((j) => JUDGE_VERDICT[j]).join(" and ")}`;
  if (open.length || world.cards.some((c) => c.target === d.target && sameCommit(c.version, d.version))) return "on approval in the Inbox";
  if (isHeldPromotion(d)) return "for the ops manager to ask for approval";
  return null;
}

/** A waiting rung in words: "Waits on the gates", "Waits on the Security lead's verdict". */
export const waitsWords = (rung: Pick<VersionRung, "line">): string => `Waits ${rung.line ?? "on the gates"}`;

const absent: VersionRung = { state: "absent", at: null, until: null, line: null };
const none: VersionRung = { state: "none", at: null, until: null, line: null };

/** One place's story with one version: how it reached it, and what took it out. */
interface AtPlace {
  rung: VersionRung;
  /** The commit that replaced it there, where one did. */
  replacedBy: string | null;
}

/** What one place did with one version, from its deliveries, oldest first. */
function atPlace(sha: string, history: { d: Delivered; c: Carried | null }[], waits: (d: Delivered) => string | null): AtPlace | null {
  const delivered = history.filter((h) => h.d.state === "delivered");
  const reached = delivered.findIndex((h) => sameCommit(h.c?.sha, sha));
  if (reached >= 0) {
    const at = finishedAt(delivered[reached].d);
    // Its last stay is the one that counts, where it came back: it starts at
    // the first of the deliveries carrying it since another build last ran.
    const lastStay = delivered.map((h, i) => ({ h, i })).filter((x) => sameCommit(x.h.c?.sha, sha)).at(-1)!.i;
    let stayFrom = lastStay;
    while (stayFrom > 0 && sameCommit(delivered[stayFrom - 1].c?.sha, sha)) stayFrom--;
    const after = delivered.slice(lastStay + 1).find((h) => !sameCommit(h.c?.sha, sha)) ?? null;
    const stayAt = finishedAt(delivered[stayFrom].d);
    // Brought back only where another build ran here between two stays: a
    // newer version of the target carrying the same build is the same stay (AFK-9450).
    const broughtBack = stayFrom !== reached;
    if (!after) return { rung: { state: "done", at: broughtBack ? stayAt : at, until: null, line: broughtBack ? "brought back by a rollback" : null }, replacedBy: null };
    const backTo = after.c?.sha ?? null;
    const rolledBack = !!backTo && delivered.slice(0, lastStay).some((h) => sameCommit(h.c?.sha, backTo));
    if (rolledBack) {
      return { rung: { state: "rolled-back", at: stayAt, until: finishedAt(after.d), line: firstLine(after.d.what) }, replacedBy: backTo };
    }
    return { rung: { state: "done", at: broughtBack ? stayAt : at, until: finishedAt(after.d), line: broughtBack ? "brought back by a rollback" : null }, replacedBy: backTo };
  }
  const mine = history.filter((h) => sameCommit(h.c?.sha, sha)).map((h) => h.d);
  const running = mine.find((d) => d.state === "running");
  if (running) return { rung: { state: "doing", at: running.confirmedAt ?? running.createdAt, until: null, line: null }, replacedBy: null };
  const evaluated = mine.find((d) => d.state === "evaluated");
  if (evaluated) return { rung: { state: "waiting", at: evaluated.createdAt, until: null, line: waits(evaluated) }, replacedBy: null };
  const refused = mine.filter((d) => d.state === "refused" || d.state === "declined" || d.state === "failed").at(-1);
  if (refused) return { rung: { state: "refused", at: finishedAt(refused), until: null, line: whyRefused(refused) }, replacedBy: null };
  return null;
}

/** Which place's story speaks for a rung holding several: under way first, then rolled back, then where it runs now. */
const RUNG_ORDER: VersionRung["state"][] = ["doing", "rolled-back", "done", "waiting", "refused"];

function rungOf(sha: string, places: { d: Delivered; c: Carried | null }[][], waits: (d: Delivered) => string | null): AtPlace {
  const each = places.map((h) => atPlace(sha, h, waits)).filter((x): x is AtPlace => !!x);
  if (!each.length) return { rung: none, replacedBy: null };
  const rank = (x: AtPlace) => {
    const i = RUNG_ORDER.indexOf(x.rung.state);
    // Among places it reached, one where it still runs speaks before one that replaced it.
    return i * 2 + (x.rung.state === "done" && x.rung.until ? 1 : 0);
  };
  return each.sort((a, b) => rank(a) - rank(b))[0];
}

const RUNG_WORD: Record<PlaceRung, string> = { staging: "staging", production: "production", released: "the release channel" };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** A duration between two events, in words: "31 minutes", "2 hours", "3 days". */
export function between(from: string, to: string): string {
  const mins = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 60_000));
  if (mins < 120) return `${mins} ${mins === 1 ? "minute" : "minutes"}`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} hours`;
  return `${Math.round(hours / 24)} days`;
}

/** Where a version stands, in a line, and how it reads at a glance. */
function standing(
  rungs: Record<VersionRungName, VersionRung>,
  replacedBy: Partial<Record<PlaceRung, string | null>>,
  build: ReleaseBuildLine | null,
  overtaken: { rung: PlaceRung; by: string } | null,
): { stands: string; tone: VersionTone } {
  const built = rungs.built;
  if (built.state === "refused") return { stands: build?.state === "interrupted" ? "The build was interrupted" : "The build failed", tone: "refused" };
  if (built.state === "doing") return { stands: "Building", tone: "moving" };
  const present = PLACE_RUNGS.filter((r) => rungs[r].state !== "absent");
  for (const r of present) {
    const g = rungs[r];
    if (g.state === "rolled-back") {
      const after = g.at && g.until ? ` after ${between(g.at, g.until)}` : "";
      return { stands: `${cap(RUNG_WORD[r])} rolled it back${after}${g.line ? `: ${g.line}` : ""}`, tone: "rolled-back" };
    }
  }
  for (const r of present) if (rungs[r].state === "doing") return { stands: `Being delivered to ${RUNG_WORD[r]}`, tone: "moving" };
  for (const r of present) if (rungs[r].state === "waiting") return { stands: `${waitsWords(rungs[r])} for ${RUNG_WORD[r]}`, tone: "moving" };
  const reached = present.filter((r) => rungs[r].state === "done");
  const top = reached.at(-1) ?? null;
  const refusedAt = present.find((r) => rungs[r].state === "refused" && (!top || present.indexOf(r) > present.indexOf(top)));
  if (refusedAt) {
    const line = rungs[refusedAt].line;
    return { stands: `Refused for ${RUNG_WORD[refusedAt]}${line ? `: ${line}` : ""}`, tone: "refused" };
  }
  if (top === "released") return { stands: "Released", tone: "released" };
  if (top) {
    const g = rungs[top];
    if (g.until) {
      const by = replacedBy[top];
      return { stands: `${cap(RUNG_WORD[top])} ran it until ${by ? short(by) : "another version"} replaced it`, tone: "settled" };
    }
    const next = present[present.indexOf(top) + 1];
    const where = top === "staging" ? "On staging" : top === "production" ? "In production" : `On ${RUNG_WORD[top]}`;
    return next ? { stands: `${where}. ${cap(RUNG_WORD[next])} hasn't taken it yet`, tone: "moving" } : { stands: where, tone: "settled" };
  }
  if (!present.length) return { stands: "Built. The group has no place on a rung", tone: "settled" };
  if (overtaken) return { stands: `${cap(RUNG_WORD[overtaken.rung])} took ${short(overtaken.by)} after it`, tone: "settled" };
  return { stands: `Built. ${cap(RUNG_WORD[present[0]])} hasn't taken it yet`, tone: "moving" };
}

/** A version before its rungs are read: its commit, when it was built or first delivered, and its build in the train's group. */
type Seed = { repo: string; sha: string; at: string; build: ReleaseBuildLine | null };

/**
 * A group's versions, newest first: each commit its deliveries carried, and
 * in the train's group each build a delivery to a place that runs the
 * release carried, a release (AFK-12339), seeded from its build.
 */
function seedsOf(world: VersionWorld, deliveries: Delivered[], byName: Map<string, DeliveryTarget>, train: TrainGroup | null): Seed[] {
  const seeds: Seed[] = [];
  const seeding = train ? deliveries.filter((d) => runsRelease(byName.get(d.target)!, train)) : deliveries;
  // A sha built twice (an interrupted build, built again) is its newest build.
  const builds = train ? [...world.builds].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) : [];
  for (const d of seeding) {
    const c = carriedBy(world, d, byName);
    if (c) addSeed(seeds, c, d, c.repo === train?.repo ? builds : []);
  }
  return seeds.sort((a, b) => b.at.localeCompare(a.at));
}

/** `d`'s version among `seeds`: added where it is new, else first delivered at `d` where it has no build and `d` came first. */
function addSeed(seeds: Seed[], c: Carried, d: Delivered, builds: ReleaseBuildLine[]): void {
  const seen = seeds.find((s) => s.repo === c.repo && sameCommit(s.sha, c.sha));
  if (!seen) seeds.push(seedOf(c, d, builds));
  else if (!seen.build && d.createdAt < seen.at) seen.at = d.createdAt;
}

/** A version first met in delivery `d`: from its build where one of `builds` is of its commit, else from when `d` was made. */
function seedOf(c: Carried, d: Delivered, builds: ReleaseBuildLine[]): Seed {
  const build = builds.find((b) => sameCommit(b.sha, c.sha));
  return build ? { repo: c.repo, sha: build.sha, at: build.createdAt, build } : { repo: c.repo, sha: c.sha, at: d.createdAt, build: null };
}

/** When a version's build ended, where it has one. */
const builtAtOf = (b: ReleaseBuildLine | null): string | null => b?.endedAt ?? null;

/** The versions of one group, newest first, before the list is cut to its window. */
function groupVersions(world: VersionWorld, group: string): VersionRow[] {
  const byName = new Map(world.targets.map((t) => [t.name, t]));
  const mine = world.targets.filter((t) => t.spec.place?.group === group);
  const names = new Set(mine.map((t) => t.name));
  const deliveries = world.deliveries
    .filter((d) => names.has(d.target) && d.state !== "superseded" && d.state !== "withdrawn" && d.state !== "interrupted")
    .sort((a, b) => finishedAt(a).localeCompare(finishedAt(b)));
  const historyOf = (target: string) => deliveries.filter((d) => d.target === target).map((d) => ({ d, c: carriedBy(world, d, byName) }));
  const train = world.train && world.train.group === group ? world.train : null;
  const rungPlaces: Record<PlaceRung, { d: Delivered; c: Carried | null }[][] | null> = { staging: null, production: null, released: null };
  for (const r of PLACE_RUNGS) {
    const on = mine.filter((t) => t.spec.place?.rung === r && (!train || runsRelease(t, train)));
    rungPlaces[r] = on.length ? on.map((t) => historyOf(t.name)) : null;
  }
  const seeds = seedsOf(world, deliveries, byName, train);

  type Read = { row: Omit<VersionRow, "stands" | "tone">; build: ReleaseBuildLine | null; replacedBy: Partial<Record<PlaceRung, string | null>> };
  const read: Read[] = seeds.map((s) => {
    const replacedBy: Partial<Record<PlaceRung, string | null>> = {};
    const rungs = {} as Record<VersionRungName, VersionRung>;
    const b = s.build;
    if (b) {
      rungs.built =
        b.state === "building"
          ? { state: "doing", at: b.createdAt, until: null, line: null }
          : b.state === "built"
            ? { state: "done", at: b.endedAt ?? b.createdAt, until: null, line: null }
            : { state: "refused", at: b.endedAt ?? b.createdAt, until: null, line: b.state === "interrupted" ? "interrupted" : "its build failed" };
    } else {
      rungs.built = { state: "done", at: world.landedAt.get(versionKey(s.repo, s.sha)) ?? s.at, until: null, line: null };
    }
    for (const r of PLACE_RUNGS) {
      const places = rungPlaces[r];
      if (!places) {
        rungs[r] = absent;
        continue;
      }
      const got = rungOf(s.sha, places, (d) => waitOf(world, d));
      rungs[r] = got.rung;
      replacedBy[r] = got.replacedBy;
    }
    const key = versionKey(s.repo, s.sha);
    return { row: { key, repo: s.repo, sha: s.sha, at: s.at, carries: world.carries.get(key) ?? null, builtAt: builtAtOf(b), rungs, alsoTakes: {} }, build: b, replacedBy };
  });
  for (const [i, x] of read.entries()) x.row.alsoTakes = alsoTakesOf(read.map((r) => r.row), i, rungPlaces);

  // A version no rung took, where a newer one reached a rung since, was overtaken rather than moving.
  const tookIt = (x: VersionRung) => x.state === "done" || x.state === "doing" || x.state === "waiting" || x.state === "rolled-back";
  return read.map(({ row, build, replacedBy }, i) => {
    let overtaken: { rung: PlaceRung; by: string } | null = null;
    for (const newer of read.slice(0, i)) {
      const r = PLACE_RUNGS.find((x) => tookIt(newer.row.rungs[x]));
      if (r) {
        overtaken = { rung: r, by: newer.row.sha };
        break;
      }
    }
    return { ...row, ...standing(row.rungs, replacedBy, build, overtaken) };
  });
}

/**
 * What each place on a rung takes with the version at `i` of `rows` (newest
 * first), where it took it or waits to take it: the versions between it and
 * the one that place ran before it (or runs now, where it waits), which the
 * place never ran. The first of the rung's places with a delivery of it
 * speaks for the rung.
 */
function alsoTakesOf(rows: Omit<VersionRow, "stands" | "tone">[], i: number, rungPlaces: Record<PlaceRung, { d: Delivered; c: Carried | null }[][] | null>): Partial<Record<PlaceRung, AlsoTaken[]>> {
  const v = rows[i];
  const out: Partial<Record<PlaceRung, AlsoTaken[]>> = {};
  for (const r of PLACE_RUNGS) {
    if (!TOOK_OR_WAITS.has(v.rungs[r]?.state)) continue;
    const history = (rungPlaces[r] ?? []).find((h) => h.some((x) => tookOrWaits(x, v.sha)));
    const skipped = history ? neverRan(rows, i, history) : [];
    if (skipped.length) out[r] = skipped.map((o) => ({ key: o.key, sha: o.sha, carries: o.carries }));
  }
  return out;
}

/** The rung states where a place took a version or waits to take it. */
const TOOK_OR_WAITS = new Set<VersionRung["state"] | undefined>(["done", "doing", "waiting", "rolled-back"]);
const REFUSED = new Set<Delivered["state"]>(["refused", "declined", "failed"]);
const tookOrWaits = (x: { d: Delivered; c: Carried | null }, sha: string) => sameCommit(x.c?.sha, sha) && !REFUSED.has(x.d.state);

/** The versions of `rows` between the one at `i` and what the place `history` tells of ran before it (or runs now, where it waits), which it never ran. */
function neverRan(rows: Omit<VersionRow, "stands" | "tone">[], i: number, history: { d: Delivered; c: Carried | null }[]): Omit<VersionRow, "stands" | "tone">[] {
  const v = rows[i];
  const delivered = history.filter((h) => h.d.state === "delivered");
  const reached = delivered.findIndex((h) => sameCommit(h.c?.sha, v.sha));
  // What the place ran before it: before its first stay where it reached it, else what it runs now.
  const before = (reached >= 0 ? delivered.slice(0, reached) : delivered).filter((h) => !sameCommit(h.c?.sha, v.sha)).at(-1)?.c?.sha;
  const at = before ? rows.findIndex((o, k) => k > i && sameCommit(o.sha, before)) : -1;
  const ran = (sha: string) => delivered.some((h) => sameCommit(h.c?.sha, sha));
  return at < 0 ? [] : rows.slice(i + 1, at).filter((o) => o.repo === v.repo && !ran(o.sha));
}

/** Cut to the window: 14 days, and at least the newest 10. */
export function inWindow<T extends { at: string }>(rows: T[], now: Date): T[] {
  const since = new Date(now.getTime() - VERSIONS_DAYS * DAY_MS).toISOString();
  return rows.filter((r, i) => i < VERSIONS_AT_LEAST || r.at >= since);
}

/** Every group's versions, newest first, cut to the window unless `cut` is false. */
export function buildVersions(world: VersionWorld, opts: { cut?: boolean } = {}): VersionGroup[] {
  return groupNames(world.targets).map((name) => {
    const all = groupVersions(world, name);
    return { name, train: world.train?.group === name, versions: opts.cut === false ? all : inWindow(all, world.now) };
  });
}

/** A group's newest moving version, else its newest. */
export function leadVersion(versions: VersionRow[]): VersionRow | null {
  return versions.find((v) => v.tone === "moving") ?? versions[0] ?? null;
}
