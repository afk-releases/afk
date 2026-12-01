import type { ClockSpec } from "./clock";
import type { DoorReading, RouteFlag, RouteHold, RouteReading } from "./domain/delivery-chains";
import type { RoleJob } from "./domain/jobs";
import type { Product } from "./domain/products";
import { findingTell, registerOwner, tellOnce, type FindingTell, type RegisterRow } from "./findings";
import { readQualityTargets } from "./quality-targets";
import type { TargetsReading } from "./quality-target-types";
import { afkOf, byPeople, DAY_MS, FLUSH_MS, hourOf, judge, runningVersion, setSlowTargets, TARGETS, type RouteCondition, type SlowerFits } from "./route-timings";
import { checkWindow, heldReader, holding, holdKey, refetchesApart, startOf } from "./route-holds";
import { routeHoldLine, routeWords } from "./wakes";

/**
 * Route timings' check (AFK-1745), on the leader: what stands now under the
 * running install, as `judge` reads it against the targets afk's accepted
 * Quality register signs on its `targets:` line (AFK-1752; AFK-1745's
 * `TARGETS` where it signs none) and against the last install, kept in
 * `route_flags` for Overview's *Worth a look*; a
 * condition no longer found is cleared; and each new one reaches its owner
 * once (`registerOwner`), on the afk product, whose register it is. Since AFK-2106
 * it reaches them through `SessionManager.tell`, one message per owner per
 * check naming every condition not yet told: a live owner is told, one
 * finishing hears at its turn end, and one with no session live is woken
 * with the words, told once as every finding is (`findings.ts`, AFK-2562). Each install
 * is judged on what people met, its warm-up included (`byPeople`, AFK-4642):
 * afk warms before the door sends anyone to it (AFK-4636), so a slow request
 * in the first minutes is a real one, and Q1, Q2 and Q5 judge it. The slower
 * rule leaves the warm-up unjudged, a load of its own, and judges a route
 * only on hours over that have a like hour under the last install
 * (`judgeSlowerAtLikeHours`, AFK-3536), so a look unlike every hour there
 * is Q1's and Q2's alone; the route budgets hold a warm look's reads at
 * landing. A
 * prefetch is not judged (AFK-2211): a route Next only prefetched behind a
 * link raises nothing, however slow. Nor is software's request (AFK-2470).
 * A person's refetch of an answer the tab already draws (AFK-6307) counts
 * toward Q5 alone: Q1, Q2 and the slower rule read the looks people wait
 * on, the first look at each view and every fetch a press awaits, and the
 * slower rule leaves refetches out only where the install before marked
 * them too (`refetchesApart`). A
 * route this install served too few looks of for a p95 is read on the day's
 * looks under every install (AFK-3247), so a told row stands through an
 * install's first looks and is carried onto the next one.
 * One too quiet for a p95 even so is judged on its single slow request
 * (AFK-4640): told once, and again only on a newer slow request.
 *
 * Readings are kept 30 days: long enough to compare an install with the last
 * however far apart they were, and for a gate's window (AFK-1752).
 */
export const CHECK_MS = 5 * 60_000;

/**
 * The slower rule's fits, kept across checks of the running install against
 * the last (AFK-3536): the check reads only hours over, which never change,
 * so the fit up to one is worked out once, not at every check (rule 2.20).
 * Only the two installs' own are kept.
 */
const slowerFits: SlowerFits = new Map();
export const KEEP_MS = 30 * DAY_MS;

export interface RouteCheckWorld {
  version: () => string;
  /** When this server started: the running install's start until its first flush lists it (AFK-7383). */
  started: () => string;
  /** In the order their servers started (AFK-2122): when, where kept, and the hour of each's first reading. */
  routeInstalls: () => Promise<{ version: string; started?: string | null; first: string; last: string }[]>;
  routeReadingsOf: (versions: string[]) => Promise<RouteReading[]>;
  /** Every install's rows from `fromIso` up to `toIso` (AFK-3247): the window a quiet route is pooled over. */
  routeReadingsBetween: (fromIso: string, toIso: string) => Promise<RouteReading[]>;
  /** The first install kept with a refetch row, and when its server started (AFK-6307); null, or absent, where none is kept. */
  firstRefetchInstall?: () => Promise<{ version: string; started: string } | null>;
  /** The front door's hours from `fromIso` on (AFK-4641); none where its log never reached afk. */
  doorReadingsSince: (fromIso: string) => Promise<DoorReading[]>;
  openRouteFlags: () => Promise<RouteFlag[]>;
  /** Note a condition standing; `held`, a role, stamps a new spell as told to it, with no words (AFK-7384). */
  noteRouteFlag: (f: RouteCondition, at: string, held?: string) => Promise<void>;
  /** The todos that hold routes' fixes (AFK-7384), each with whether it is still open. */
  routeHolds: () => Promise<RouteHold[]>;
  /** Lift a hold whose todo closed, taking the stamp off what still stands for its route. Whether it was. */
  liftRouteHold: (h: RouteHold, at: string) => Promise<boolean>;
  /** Whether the running install's commit carries `landed`, a commit on afk's main (AFK-10766). */
  carries: (running: string, landed: string) => Promise<boolean>;
  /**
   * Insert a target condition new under its install on the spell of the
   * newest row for its method, route and quality under an earlier install,
   * stamp and all, where that row was told and either is the install
   * before's (`from`) and had not cleared before `stoodAt` (AFK-2415), or
   * last stood with the condition's slow mark (AFK-3247). Whether it was.
   */
  carryRouteFlag: (f: RouteCondition, from: string | null, stoodAt: string, at: string) => Promise<boolean>;
  clearRouteFlags: (fs: RouteCondition[], at: string) => Promise<void>;
  /** Stamp conditions told to `role` at `at`, where still standing and never told: those claimed. */
  claimRouteFlags: (fs: RouteCondition[], role: string, at: string) => Promise<RouteFlag[]>;
  /** Take that claim's stamps off again: the words never arrived. */
  unclaimRouteFlags: (fs: RouteCondition[], role: string, at: string) => Promise<void>;
  pruneRouteReadings: (beforeIso: string) => Promise<void>;
  /** The product whose register the board's routes read against: afk's own. */
  afkProduct: () => Promise<Product | null>;
  /** Words to a product's role through the one door, as every told-once reading's (`FindingTell`). */
  tell: FindingTell;
  /** The targets its accepted Quality register signs (AFK-1752). */
  qualityTargets: (productId: string) => Promise<TargetsReading>;
}

/** Whether two readings hold the same slow mark, as the store's `SAME_MARK` reads them. */
const sameMark = (a: RouteFlag["reading"], b: RouteFlag["reading"]) => !!a.slowMark && !!b.slowMark && a.slowMark.hour === b.slowMark.hour && a.slowMark.slow === b.slowMark.slow;

const keyOf = (f: Pick<RouteFlag, "version" | "method" | "route" | "kind" | "quality">) =>
  `${f.version} ${f.method} ${f.route} ${f.kind} ${f.quality}`;

export async function checkRoutes(world: RouteCheckWorld, now: Date): Promise<{ standing: number; reached: number }> {
  const at = now.toISOString();
  const version = world.version();
  // The installs, with the running one as the newest until its first flush
  // lists it, so its first check carries what stood told before it
  // (AFK-7383); the day judged; and the window's rows of the installs
  // before this one, newest first, for a route this one served too few
  // looks of (AFK-3247). `checkWindow` decides it, for a hold's figures too.
  const checked = await checkWindow({ version, started: world.started, routeInstalls: world.routeInstalls, routeReadingsBetween: world.routeReadingsBetween, firstRefetchInstall: world.firstRefetchInstall, now });
  const { installs, mine, since, earlier } = checked;
  // The last install: the one whose server started before this one's.
  const before = mine > 0 ? installs[mine - 1] : null;
  const readings = byPeople(await world.routeReadingsOf(before ? [version, before.version] : [version]));
  const life = readings.filter((r) => r.version === version);
  // The door's hours count from this install's start (AFK-4641): a 5xx the
  // door gave under the install before is that install's.
  const stoodAt = installs[mine].started ?? installs[mine].first;
  const doorFrom = hourOf(Date.parse(stoodAt)) > since ? hourOf(Date.parse(stoodAt)) : since;
  const door = await world.doorReadingsSince(doorFrom);
  const product = await world.afkProduct();
  const signed = product ? await world.qualityTargets(product.id) : null;
  const targets = signed?.ok ? signed.targets : TARGETS;
  // A request slower than these has its time split (AFK-2213).
  setSlowTargets(targets);
  // The slower rule reads only hours over, and flushed: an hour's last looks
  // are added up to a flush after it ends (AFK-3536).
  const hourNow = hourOf(now.getTime() - 2 * FLUSH_MS);
  for (const k of slowerFits.keys()) if (!before || !k.startsWith(`${version} ${before.version} `)) slowerFits.delete(k);
  const standing = judge({
    targets,
    version,
    day: life.filter((r) => r.hour >= since),
    earlier,
    life,
    before: before ? { version: before.version, readings: readings.filter((r) => r.version === before.version) } : null,
    door,
    single: true,
    hourNow,
    kept: slowerFits,
    refetchesApart: refetchesApart(before ? startOf(before) : null, checked.markedFrom ?? null),
  });

  const holds = await liftClosedHolds(world, version, life, at);

  const open = await world.openRouteFlags();
  const found = new Set(standing.map(keyOf));
  await world.clearRouteFlags(open.filter((f) => !found.has(keyOf(f))), at);
  // An install that leaves a route's cost alone leaves its finding alone
  // (AFK-2415, rule 2.17): a speed target row new under this install takes
  // the spell of the last install's, told and still standing when this
  // server started, so nobody is told again. What the install did to the
  // route is the slower row's to tell, and Q5 has none, so it never carries.
  const standingNow = new Map(open.map((f) => [keyOf(f), f]));
  // A route an open todo holds (AFK-7384): a new spell, or a row not yet
  // told, is stamped as told to its owner with no words, unless it reads
  // worse by the slower rule than when the hold was decided. The day before
  // a decision is read only for such a row.
  const held = heldReader(checked, version, hourNow);
  const heldDays = new Map<string, RouteReading[]>();
  const heldDay = (h: RouteHold) => async () => {
    let rows = heldDays.get(h.decidedAt);
    if (!rows) heldDays.set(h.decidedAt, (rows = byPeople(await world.routeReadingsBetween(new Date(Date.parse(h.decidedAt) - DAY_MS).toISOString(), h.decidedAt))));
    return rows;
  };
  const quietFor = async (c: RouteCondition): Promise<string | undefined> => {
    const hold = holds.get(holdKey(c));
    const owner = product ? registerOwner(c.quality as RegisterRow, product.rolesOn) : null;
    if (!holding(hold) || !owner) return undefined;
    // A told row standing keeps its spell, and its stamp, unless a single
    // slow request's newer mark starts a new one (NEWER_SINGLE): only then
    // is it judged again.
    const row = standingNow.get(keyOf(c));
    if (row && row.wokenAt !== null && !(c.reading.single && !sameMark(row.reading, c.reading))) return owner;
    return held.figures(c.method, c.route) && (await held.worse(hold, heldDay(hold))) ? undefined : owner;
  };
  for (const c of standing) {
    if (c.kind === "target" && c.quality !== "Q5" && !standingNow.has(keyOf(c))) await world.carryRouteFlag(c, before?.version ?? null, stoodAt, at);
    await world.noteRouteFlag(c, at, await quietFor(c));
  }

  let reached = 0;
  if (product) {
    const owners = new Set<RoleJob>();
    for (const c of await world.openRouteFlags()) {
      const owner = c.wokenAt === null ? registerOwner(c.quality as RegisterRow, product.rolesOn) : null;
      if (owner) owners.add(owner);
    }
    // Refused while the role is paused or off, the claim is put back and
    // the next check tries again; held for a finishing one's turn end, it is
    // made as the turn ends, and counted by nothing here.
    for (const role of owners) reached += await tellOwner(world, product, role, holds);
  }

  await world.pruneRouteReadings(new Date(now.getTime() - KEEP_MS).toISOString());
  return { standing: standing.length, reached };
}

/**
 * Every hold, keyed by `holdKey`, each whose todo closed lifted first
 * (AFK-7384): what still stands for its route has its stamp taken off, and
 * tells again, since the fix didn't hold. One that landed lifts only once the
 * running install carries the landing and people's looks of the route under
 * it are read (AFK-10766), since until then the route reads as it did before
 * the fix.
 */
async function liftClosedHolds(world: RouteCheckWorld, version: string, life: RouteReading[], at: string): Promise<Map<string, RouteHold>> {
  const served = new Set(life.map((r) => `${r.method} ${r.route}`));
  const holds = new Map<string, RouteHold>();
  for (const h of await world.routeHolds()) {
    const due = !h.open && h.liftedAt === null && (h.landed === null || (served.has(`${h.method} ${h.route}`) && (await world.carries(version, h.landed))));
    if (due && (await world.liftRouteHold(h, at))) h.liftedAt = at;
    holds.set(holdKey(h), h);
  }
  return holds;
}

/** Tell one owner of every condition of theirs not yet told (AFK-2106), as `tellOnce` tells. */
async function tellOwner(world: RouteCheckWorld, product: Product, role: RoleJob, holds: Map<string, RouteHold>): Promise<number> {
  // A held row tells only where its hold lifted or it read worse (AFK-7384),
  // and says which; a spell begun after a lift is a new finding.
  const held = (f: RouteFlag) => {
    const h = holds.get(holdKey(f));
    return h && ((h.liftedAt !== null && f.since <= h.liftedAt) || holding(h)) ? routeHoldLine(h, f) : null;
  };
  return await tellOnce(world.tell, product.id, role, {
    reading: "route",
    due: async () => (await world.openRouteFlags()).filter((f) => f.wokenAt === null && registerOwner(f.quality as RegisterRow, product.rolesOn) === role),
    claim: world.claimRouteFlags,
    unclaim: world.unclaimRouteFlags,
    words: (flags) => ({
      message: routeWords(flags.map((f) => ({ ...f, held: held(f) }))),
      event: { type: "route_conditions", payload: { conditions: flags.map((f) => ({ version: f.version, method: f.method, route: f.route, kind: f.kind, quality: f.quality })) } },
    }),
  });
}

async function platformWorld(): Promise<RouteCheckWorld> {
  const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/route-readings")) };
  const { roleWakes } = await import("./role-wakes");
  const { afkBare } = await import("./install-commit");
  const { carriesCommit } = await import("./place-carries");
  const { installedVersion } = await import("./installs");
  return {
    version: runningVersion,
    started: () => new Date(performance.timeOrigin).toISOString(),
    routeInstalls: db.routeInstalls,
    routeReadingsOf: db.routeReadingsOf,
    routeReadingsBetween: db.routeReadingsBetween,
    firstRefetchInstall: db.firstRefetchInstall,
    doorReadingsSince: db.doorReadingsSince,
    openRouteFlags: db.openRouteFlags,
    noteRouteFlag: db.noteRouteFlag,
    routeHolds: db.routeHolds,
    liftRouteHold: db.liftRouteHold,
    carries: async (running, landed) => carriesCommit(installedVersion(running) ?? running, landed, [...(await afkBare()), process.cwd()], { docs: true }),
    carryRouteFlag: db.carryRouteFlag,
    clearRouteFlags: db.clearRouteFlags,
    claimRouteFlags: db.claimRouteFlags,
    unclaimRouteFlags: db.unclaimRouteFlags,
    pruneRouteReadings: db.pruneRouteReadings,
    afkProduct: async () => afkOf(await db.listProducts("active")),
    qualityTargets: async (productId) => await readQualityTargets(productId),
    tell: findingTell(roleWakes, "route"),
  };
}

export const routeCheckClock: ClockSpec = {
  name: "route timings check",
  everyMs: CHECK_MS,
  tick: async (now) => await checkRoutes(await platformWorld(), now),
};
