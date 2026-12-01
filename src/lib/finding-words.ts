import { type A11yCheck, type A11yPlace, type BoardFlag, type BrowserFlag, type LandingFlag, type LookItem, type RouteFlag, type RouteFlagKind, type StallSpell } from "./domain/delivery-chains";
import { ROLE_LABEL, type RoleJob } from "./domain/jobs";
import { type Product } from "./domain/products";
import { ROLE_TAB } from "./domain/sessions";
import { pageName, placesLeft, rulesOf, unreadOf } from "./a11y-check";
import { findingOwner, READINGS, type ReadingName, type RegisterRow } from "./findings";
import { overBy } from "./landing-speed";
import type { QualityTargets, TargetQuality } from "./quality-target-types";
import { readsOnItsSide, targetWords } from "./target-words";

/**
 * Each told-once reading's rows on Overview's *Worth a look* (AFK-2562,
 * AFK-2685): its look reads what stands, folds it, and words each row here,
 * on the server, which knows the scope. So the answer carries one shape for
 * every reading's finding, `row`'s text and label beside its `href` and
 * `since`, and what a row is worded from never leaves the server. `LOOKS` is
 * keyed by `READINGS`, so a reading added there fails the typecheck until it
 * declares its look here, and no reader switches on readings.
 */
export type Finding = Extract<LookItem, { kind: "finding" }>;

/** What the looks read: each reading's standing findings. */
export interface FindingDeps {
  /** The conditions route timings' check holds standing (AFK-1745). */
  routeFlags(): Promise<RouteFlag[]>;
  /** The targets its route check judges by: its signed register's, else AFK-1745's (AFK-2057). */
  routeTargets(product: Product): Promise<QualityTargets>;
  /** What the accessibility check read of the running install's pages, or null before it has (AFK-2045). */
  a11yCheck(): Promise<A11yCheck | null>;
  /** The counts the board-size reading finds the real board has outgrown `REAL` in (AFK-2105). */
  boardFlags(): Promise<BoardFlag[]>;
  /** The spells of long stalls whose last stall came at or after `sinceIso` (AFK-2295). */
  stallSpells(sinceIso: string): Promise<StallSpell[]>;
  /** The landing-speed reading's open flags, every product's (AFK-2359). */
  landingFlags(): Promise<LandingFlag[]>;
  /** The installs Q5's browser reading finds past the browser target (AFK-2873). */
  browserFlags(): Promise<BrowserFlag[]>;
}

/** Where the looks read from. */
export interface LookAt {
  /** The scope's live products. */
  products: Product[];
  /** afk's own, where the scope holds it: the board's readings are its. */
  home: Product | null;
  /** When the minute was computed, which the stalls' hold counts back from. */
  at: string;
  /** Whether the scope is one product, so a row says "Its" rather than its name. */
  here: boolean;
}

type Look = (deps: FindingDeps, at: LookAt) => Promise<Finding[]>;

const productHref = (slug: string) => `/p/${encodeURIComponent(slug)}`;

/**
 * A finding as the answer carries it: dealt with on its owner's tab, or at
 * the product where none of its row's owners is on.
 */
function finding(reading: ReadingName, product: Product, owner: RoleJob | null, key: string, since: string | null, text: string): Finding {
  const href = productHref(product.slug);
  return {
    kind: "finding",
    reading,
    key,
    since,
    href: owner ? `${href}/${ROLE_TAB[owner]}` : href,
    productId: product.id,
    productName: product.name,
    owner,
    row: { text, label: owner ? ROLE_LABEL[owner] : product.name },
  };
}

/** A spell of long stalls stands while its holder is within its hold, two quiet hours (`READINGS.stall`). */
const STALL_HOLD_MS = READINGS.stall.hold.hours * 3_600_000;

export const LOOKS = {
  /**
   * A route of the board's over its register target, or slower than under
   * the last install (AFK-1745): afk's, so wherever afk is in the scope, and
   * dealt with on the page of the manager it woke. Two or more fold.
   */
  route: async (deps, { home, here }) => {
    if (!home) return [];
    const routes: RouteCondition[] = (await deps.routeFlags()).map((f) => ({
      key: `route:${f.version}:${f.method}:${f.route}:${f.kind}:${f.quality}`,
      since: f.since,
      method: f.method,
      route: f.route,
      flag: f.kind,
      quality: f.quality,
      reading: f.reading,
      owner: findingOwner(f.wokenRole, f.quality as RegisterRow, home.rolesOn),
    }));
    // Two or more can fold, and a fold needs the register's targets.
    const rows = routes.length > 1 ? foldRoutes(routes, await deps.routeTargets(home)) : routes;
    return rows.map((r) =>
      finding("route", home, r.owner, r.key, r.since, "family" in r ? routesRow(r, home.name, here) : routeRow(r, home.name, here)),
    );
  },

  /**
   * The board's spells of long stalls still standing (AFK-2295): Q1's, one
   * row for them all, told to its owner.
   */
  stall: async (deps, { home, at }) => {
    if (!home) return [];
    const spells = await deps.stallSpells(new Date(Date.parse(at) - STALL_HOLD_MS).toISOString());
    if (spells.length === 0) return [];
    const owner = findingOwner(spells.find((s) => s.wokenRole)?.wokenRole ?? null, READINGS.stall.owner, home.rolesOn);
    return [
      finding(
        "stall",
        home,
        owner,
        `stall:${spells.map((s) => `${s.holder}@${s.since}`).join(",")}`,
        spells.map((s) => s.since).sort()[0],
        stallRow(spells),
      ),
    ];
  },

  /**
   * A product's landings or checks slower than its past or its targets
   * (AFK-2359): one row naming the furthest over, at every scope holding the
   * product. afk's holds the place's flag, so its row stands for that alone;
   * every product's row ends by saying the place slowed.
   */
  landing: async (deps, { products, here }) => {
    const flags = await deps.landingFlags();
    const placeSlowed = flags.some((f) => f.measure === "place");
    return products.flatMap((product) => {
      const mine = flags.filter((f) => f.productId === product.id);
      if (mine.length === 0) return [];
      const own = mine.filter((f) => f.measure !== "place").sort((a, b) => overBy(b) - overBy(a));
      const owner = findingOwner(mine.find((f) => f.wokenRole)?.wokenRole ?? null, READINGS.landing.owner, product.rolesOn);
      const speed: LandingSpeed = {
        worst: own[0] ?? null,
        namesRepo: product.repos.filter((r) => r.lander).length > 1,
        more: Math.max(0, own.length - 1),
        placeSlowed,
      };
      return [finding("landing", product, owner, `landing-speed:${product.id}`, mine.map((f) => f.since).sort()[0], landingRow(speed, product.name, here))];
    });
  },

  /**
   * What the accessibility check found on afk's pages under the running
   * install (AFK-2045): Q8's, one row whatever it found, dealt with on the
   * page of the manager it woke. Pages it couldn't read, once that stands,
   * are a row too (AFK-2094), so Q8 never goes unread unseen, and so are
   * places read before they settled (AFK-2195), naming the first, and places
   * it couldn't scroll through in time (AFK-2511), and those it couldn't
   * read at all (AFK-2750), apart. A read still in its legs is no row.
   */
  a11y: async (deps, { home, here }) => {
    if (!home) return [];
    const check = await deps.a11yCheck();
    if (!check) return [];
    const unread = unreadOf(check);
    const left = check.outcome === "read" ? placesLeft(check.unsettled) : { unsettled: [], cut: [], failed: [] };
    const placesOf = (places: A11yPlace[]) => (places.length > 0 ? { places: places.length, first: `${pageName(places[0].page)} at ${places[0].width}` } : null);
    const unsettled = placesOf(left.unsettled);
    const cut = placesOf(left.cut);
    const failed = placesOf(left.failed);
    if (!unread && !(check.outcome === "read" && (check.findings.length > 0 || unsettled || cut || failed))) return [];
    const owner = findingOwner(check.wokenRole, READINGS.a11y.owner, home.rolesOn);
    const found: A11yFound = unread ? { rules: [], unread, unsettled: null, cut: null, failed: null } : { rules: rulesOf(check.findings), unread: null, unsettled, cut, failed };
    return [finding("a11y", home, owner, `a11y:${check.version}`, check.checkedAt, a11yRow(found, home.name, here))];
  },

  /**
   * The counts the real board holds more of than `REAL` says (AFK-2105), one
   * row for them all, dealt with on the page of Q3's owner, whom it told.
   */
  board: async (deps, { home }) => {
    if (!home) return [];
    const outgrown = await deps.boardFlags();
    if (outgrown.length === 0) return [];
    const owner = findingOwner(outgrown.find((f) => f.wokenRole)?.wokenRole ?? null, READINGS.board.owner, home.rolesOn);
    return [
      finding(
        "board",
        home,
        owner,
        `board:${outgrown.map((f) => `${f.count}>${f.real}`).join(",")}`,
        outgrown.map((f) => f.since).sort()[0],
        boardRow(outgrown),
      ),
    ];
  },

  /**
   * The installs whose pages broke in people's browsers past Q5's browser
   * target (AFK-2873): afk's, one row for them all with counts only, dealt
   * with on the page of Q5's owner, whom it told.
   */
  browser: async (deps, { home }) => {
    if (!home) return [];
    const flags = await deps.browserFlags();
    if (flags.length === 0) return [];
    const owner = findingOwner(flags.find((f) => f.wokenRole)?.wokenRole ?? null, READINGS.browser.owner, home.rolesOn);
    return [
      finding(
        "browser",
        home,
        owner,
        `browser:${flags.map((f) => f.version).join(",")}`,
        flags.map((f) => f.since).sort()[0],
        browserRow(flags),
      ),
    ];
  },

  /**
   * A held role wake (AFK-8391) draws no row: it is told to afk's ops
   * manager alone. On afk's Overview its row would name another client's
   * product to everyone who reads afk, and on the held product's Overview
   * it would send people to that product's own managers, who were not told.
   */
  wake: async () => [],
} satisfies { [R in ReadingName]: Look };

/** The order Worth a look lists the readings' rows in, by their keys' order above. */
export const FINDING_ORDER = Object.keys(LOOKS) as ReadingName[];

/** Every told-once reading's rows at the scope. */
export async function findingsAt(deps: FindingDeps, at: LookAt): Promise<Finding[]> {
  return (await Promise.all(FINDING_ORDER.map((r) => LOOKS[r](deps, at)))).flat();
}

/* ---------------------------------------------------------------------------
 * What each reading's row is worded from, and its words. `name` is the
 * finding's product's, and `here` whether the scope is that product.
 * ------------------------------------------------------------------------- */

/** One route condition. */
export interface RouteCondition {
  key: string;
  since: string | null;
  method: string;
  route: string;
  flag: RouteFlagKind;
  /** The register's row it reads against: Q1, Q2 or Q5. */
  quality: string;
  reading: RouteFlag["reading"];
  /** The manager it is dealt with by; null where none of its row's owners is on (`registerOwner`). */
  owner: RoleJob | null;
}

/**
 * Two or more of one product's route conditions of one kind for one owner,
 * folded into one row (AFK-1994): `speed` holds Q1 and Q2, over target or
 * slower, and `errors` Q5.
 */
export interface RouteFold {
  key: string;
  since: string | null;
  family: "speed" | "errors";
  /** Conditions over their target, and (speed only) slower since the last install. */
  over: number;
  slower: number;
  /**
   * The furthest past its own target: p95 ÷ its speed target, or its error
   * share ÷ Q5. `target` is the one it was judged against (AFK-2057), and
   * `quality` the register's row it reads against.
   */
  worst: { method: string; route: string; quality: string; p95: number | null; target: number; requests: number; errors: number; door?: number; single?: number };
  owner: RoleJob | null;
}

/**
 * A product's route conditions, one row per owner and kind (AFK-1994): two
 * or more of a kind fold into a row naming the worst, so twenty slow routes
 * don't bury the one condition of another kind. Speed (Q1, Q2, over target
 * or slower) and server errors (Q5) are different kinds, since one owner can
 * hold both while the tech lead is off. A single one stays as it is.
 *
 * Each is ranked by the target it was judged against (AFK-2057): its
 * reading's own, or for a slower condition, which carries none, `targets`,
 * the register's for its method as the route check reads them.
 */
export function foldRoutes(routes: RouteCondition[], targets: QualityTargets): (RouteCondition | RouteFold)[] {
  const groups = new Map<string, RouteCondition[]>();
  for (const r of routes) {
    const family = r.quality === "Q5" ? "errors" : "speed";
    const key = `${r.owner}:${family}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const out: (RouteCondition | RouteFold)[] = [];
  for (const [key, group] of groups) {
    if (group.length === 1) {
      out.push(group[0]);
      continue;
    }
    const family = group[0].quality === "Q5" ? "errors" : "speed";
    // How far past its own target each is: p95 over its speed target (a
    // slower row takes its method's), or its share of server errors over Q5.
    const target = (r: RouteCondition) => r.reading.target ?? targets[r.quality as TargetQuality];
    const past = (r: RouteCondition) =>
      family === "errors"
        ? r.reading.requests > 0 ? r.reading.errors / r.reading.requests / target(r) : 0
        : (r.reading.single?.ms ?? r.reading.p95 ?? 0) / target(r);
    const worst = group.reduce((a, b) => (past(b) > past(a) ? b : a));
    const newest = group.reduce<string | null>((a, b) => (b.since && (!a || b.since > a) ? b.since : a), null);
    out.push({
      key: `routes:${key}`,
      since: newest,
      family,
      over: group.filter((r) => r.flag === "target").length,
      slower: group.filter((r) => r.flag === "slower").length,
      worst: {
        method: worst.method,
        route: worst.route,
        quality: worst.quality,
        p95: worst.reading.p95,
        target: target(worst),
        requests: worst.reading.requests,
        errors: worst.reading.errors,
        door: atTheDoor(worst.reading),
        ...(worst.reading.single ? { single: worst.reading.single.ms } : {}),
      },
      owner: group[0].owner,
    });
  }
  return out;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * How many of a Q5 reading's 5xx the hub's front door gave past afk's
 * server's own (AFK-4641): the door's log counts the server's 5xx too, so
 * only those beyond them were the door's alone.
 */
export function atTheDoor(r: RouteFlag["reading"]): number {
  return r.door ? Math.max(0, r.door.errors - r.door.server) : 0;
}

/** The clause a Q5 row adds for 5xx given at the front door, or nothing. */
const doorClause = (n: number) => (n > 0 ? `, ${n} of them at the front door, not afk's server` : "");

export function routeRow(item: RouteCondition, name: string, here: boolean): string {
  const route = `${here ? "" : `${name}'s `}${item.method} ${item.route}`;
  const r = item.reading;
  return item.flag === "slower"
    ? `${route} got slower since the last install: p95 ${duration(r.beforeP95)} → ${duration(r.p95)}.`
    : item.quality === "Q5"
      ? `${route} failed ${r.errors} of its ${plural(r.requests, "request")} with a server error in the last day${doorClause(atTheDoor(r))}.`
      : r.single
        ? `${route} took about ${p95Against(r.single.ms, r.target)} on one person's request, over its ${speedTarget(item.quality, r.target)} target. ${singleClause(r.single.looks)}`
        : `${route} is over its ${speedTarget(item.quality, r.target)} target: p95 ${p95Against(r.p95, r.target)} over the last day.`;
}

/**
 * Why one slow request is a row of its own (AFK-4640): the route had too
 * few requests in the day for a p95.
 */
const singleClause = (looks: number) => `${looks === 1 ? "It was the only request" : `It had ${looks} requests`} in the last day, too few for a p95.`;

export function routesRow(item: RouteFold, name: string, here: boolean): string {
  const w = item.worst;
  // "12 of afk's routes are", or at the product "12 routes are"; "1 route is".
  const some = (n: number) => (here ? `${n} ${n === 1 ? "route" : "routes"}` : `${n} of ${name}'s routes`);
  if (item.family === "errors") {
    return `${some(item.over)} failed more than ${targetWords("Q5", w.target)} of their requests with a server error in the last day. The worst is ${w.method} ${w.route}, ${w.errors} of ${w.requests}${doorClause(w.door ?? 0)}.`;
  }
  const over = item.over === 1 ? "is over its target" : "are over their target";
  const slower = "got slower since the last install";
  const said =
    item.over === 0
      ? `${some(item.slower)} ${slower}`
      : `${some(item.over)} ${over}${item.slower > 0 ? ` and ${item.slower} ${slower}` : ""}`;
  const worst =
    w.single !== undefined
      ? `about ${p95Against(w.single, w.target)} on one person's request`
      : `at p95 ${p95Against(w.p95, w.target)}`;
  return `${said}. The worst is ${w.method} ${w.route}, ${worst} against its ${speedTarget(w.quality, w.target)} target.`;
}

/** What the accessibility check found under the running install. */
export interface A11yFound {
  /** Each axe rule or afk check broken, with how many pages and widths. */
  rules: { rule: string; places: number }[];
  /** Why its pages stand unread (AFK-2094): no browser, or a read that failed every one of its tries; null where they were read. */
  unread: { outcome: string; detail: string; tries: number } | null;
  /** The pages and widths read before they settled (AFK-2195): how many, and the first in the read's order; null where every place settled. */
  unsettled: { places: number; first: string } | null;
  /** The pages and widths it ran out of time scrolling through (AFK-2511), as `unsettled` says them; null where none. */
  cut: { places: number; first: string } | null;
  /** The pages and widths it couldn't read at all (AFK-2750), each failed on every try, as `unsettled` says them; null where none. */
  failed: { places: number; first: string } | null;
}

export function a11yRow(item: A11yFound, name: string, here: boolean): string {
  const pages = here ? "Pages" : `${name}'s pages`;
  if (item.unread) {
    const tries = item.unread.outcome === "failed" ? `, after ${plural(item.unread.tries, "try", "tries")}` : "";
    return `${pages} went unread by the accessibility check under this install: ${item.unread.detail}${tries}.`;
  }
  const shown = item.rules.slice(0, 3).map((r) => `${r.rule} on ${plural(r.places, "page and width", "pages and widths")}`);
  const more = item.rules.length > 3 ? `, and ${plural(item.rules.length - 3, "more rule")}` : "";
  const broke = item.rules.length > 0 ? `${pages} break ${plural(item.rules.length, "accessibility rule")} under this install: ${shown.join(", ")}${more}.` : "";
  const late = item.unsettled
    ? `The accessibility check read ${plural(item.unsettled.places, "page and width", "pages and widths")} before ${item.unsettled.places === 1 ? "it" : "they"} settled, ${item.unsettled.places === 1 ? "" : "first "}${item.unsettled.first}.`
    : "";
  const short = item.cut
    ? `The accessibility check ran out of time before it had scrolled through ${plural(item.cut.places, "page and width", "pages and widths")}, ${item.cut.places === 1 ? "" : "first "}${item.cut.first}.`
    : "";
  const unreadPlaces = item.failed
    ? `The accessibility check couldn't read ${plural(item.failed.places, "page and width", "pages and widths")}, ${item.failed.places === 1 ? "" : "first "}${item.failed.first}.`
    : "";
  return [broke, late, short, unreadPlaces].filter(Boolean).join(" ");
}

/** A share of views as the browser row says it: "0.73%". */
const viewShare = (n: number) => `${(100 * n).toFixed(2)}%`;

export function browserRow(flags: Pick<BrowserFlag, "version" | "breaks" | "views" | "target">[]): string {
  const shown = [...flags]
    .sort((a, b) => b.breaks / Math.max(1, b.views) - a.breaks / Math.max(1, a.views))
    .map((f) => `${f.breaks} of ${f.views} page views under ${f.version.slice(0, 7)} (${f.views > 0 ? viewShare(f.breaks / f.views) : "no views"})`);
  return `Pages broke in people's browsers more often than ${viewShare(flags[0].target)} of an install's page views: ${shown.join(", ")}.`;
}

export function boardRow(outgrown: Pick<BoardFlag, "count" | "real" | "held">[]): string {
  const shown = outgrown.map((o) => `${o.held} ${COUNT_WORDS[o.count] ?? o.count} against ${o.real}`);
  return `The board is bigger than the size afk's route budgets measure: ${shown.join(", ")}.`;
}

/** A product's landing flags, as its row names them. */
export interface LandingSpeed {
  /** Its furthest-over flag, the place's left out; null on afk's row where only the place slowed. */
  worst: Pick<LandingFlag, "repo" | "measure" | "check" | "basis" | "now" | "than"> | null;
  /** Whether the row names the repo: the product lands more than one. */
  namesRepo: boolean;
  /** Its other flags, the place's left out. */
  more: number;
  /** Whether the lander's place slowed in the last 7 days (afk's flag), which the row ends by saying. */
  placeSlowed: boolean;
}

export function landingRow(item: LandingSpeed, name: string, here: boolean): string {
  const place = item.placeSlowed ? "The lander's place slowed in the last 7 days, so the fix is afk's." : "";
  const w = item.worst;
  let said = "";
  if (w) {
    const against = LANDING_BASIS_WORDS[w.basis];
    const where = item.namesRepo ? ` on ${w.repo}` : "";
    const slower =
      w.measure === "landing"
        ? `from land to landed took ${minutes(w.now)}${where} at the median in the last 7 days, against ${minutes(w.than)} ${against}`
        : w.measure === "check"
          ? `the ${w.check} check${where} took ${minutes(w.now)} at the median in the last 7 days, against ${minutes(w.than)} ${against}`
          : `${share(w.now)} of ${w.check} check runs${where} were lost to the line in the last 7 days, against ${share(w.than)} ${against}`;
    const more = item.more > 0 ? ` And ${plural(item.more, "more measure")} over.` : "";
    // A check near its memory limit (AFK-5645) is no slower, so its row says what it is.
    said =
      w.measure === "memory"
        ? `${w.check === "setup" ? `${here ? "Setup" : `${name}'s setup`}${where} is near its memory limit: it` : `${here ? "A check" : `A check of ${name}'s`} is near its memory limit: the ${w.check} check${where}`} peaked at ${gib(w.now)} in the last 7 days, under a limit of ${gib(w.than)}, less than a fifth to spare.${more}`
        : `${here ? "Landings" : `${name}'s landings`} are slower: ${slower}.${more}`;
  }
  return [said, place].filter(Boolean).join(" ");
}

export function stallRow(spells: Pick<StallSpell, "holder" | "longestMs" | "stalls">[]): string {
  const longest = Math.max(...spells.map((s) => s.longestMs));
  const stalls = spells.reduce((n, s) => n + s.stalls, 0);
  const [first, ...rest] = [...spells].sort((a, b) => b.longestMs - a.longestMs);
  const by = first.holder === "none" ? "no clock's tick" : `the tick of ${first.holder}`;
  const more = rest.length > 0 ? ` and ${plural(rest.length, "more holder")}` : "";
  return `The board's server held its thread for up to ${seconds(longest)}: ${plural(stalls, "long stall")} held by ${by}${more}.`;
}

/** A stall's length as a row says it: "6.1 s". */
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** What a landing-speed row's figure was judged against (AFK-2359). */
const LANDING_BASIS_WORDS = { week_before: "the 7 days before", four_weeks: "four weeks earlier", target: "the target", limit: "its limit" } as const;

/** A memory figure as a row says it: "8.27 GiB". */
const gib = (n: number) => `${n.toFixed(2)} GiB`;

/** A landing-speed time as a row says it: "10.3 min". */
const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)} min`;

/** A share of runs as a row says it: "6%", "1.5%". */
const share = (s: number) => `${(s * 100).toFixed(1).replace(/\.0$/, "")}%`;

/** What each of `REAL`'s counts counts, as a board-size row says it (AFK-2105). */
const COUNT_WORDS: Record<string, string> = {
  openTodos: "open todos",
  productOpenTodos: "open todos on one product",
  productClosedTodos: "closed todos on one product",
  cards: "Activity cards",
  inboxItems: "Inbox items",
  liveExplorations: "open explorations",
  epicMembers: "members of one epic",
  roadmapRows: "Roadmap rows on one product",
  neededBy: "todos needing one todo",
  mentions: "mentions of one todo",
  sessions: "sessions live or holding a card",
  macJobs: "Mac jobs live",
  products: "products",
  clients: "clients",
  liveEpics: "epics with open work",
};

/** A route's time as a row says it: "340 ms", "1.2 s". */
function duration(ms: number | null): string {
  if (ms === null) return "—";
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1).replace(/\.0$/, "")} s`;
}

/** A speed target as the register words it (AFK-2068). */
function speedTarget(quality: string, ms: number | null): string {
  return ms === null ? "—" : targetWords(quality as TargetQuality, ms);
}

/**
 * A p95 beside its target, on its own side of it (AFK-2068): `duration()`'s
 * words, unless their rounding lands on the target or across it, as 1,011 ms
 * is "1 s" beside a 1 s target; then exact milliseconds, as the targets gate
 * words them.
 */
function p95Against(p95: number | null, target: number | null): string {
  const said = duration(p95);
  if (p95 === null || target === null || p95 < 1000) return said;
  const rounded = Number((p95 / 1000).toFixed(1)) * 1000;
  return readsOnItsSide(rounded, target, Math.sign(p95 - target) as -1 | 0 | 1) ? said : `${Math.round(p95).toLocaleString("en-GB")} ms`;
}

