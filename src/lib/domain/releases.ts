/* ---------- Releases (AFK-1659) ---------- */

import type { LandingState } from "./todos";
import type { CheckRunState } from "./check-runs";

/**
 * A gate's mark on Releases: met (green), under way (blue), not yet (a
 * ring), or waiting on a person (peach).
 */
export type ReleaseGateMark = "met" | "under-way" | "not-yet" | "you";

/** One gate a version waits on between two places. */
export interface ReleaseGate {
  /** The chain gate's key (`soak`, `verdicts`, `tool:backup`…), or `card`, `install`, `delivering`, `built`, `proof`, `sitting`. */
  key: string;
  /** Short, as the grid draws it: "soak: 17h of 24h". */
  label: string;
  /** The gate's whole reading, where the short label leaves some out: "soaked 17h of the policy's 24h: 7h to go". */
  detail?: string | null;
  mark: ReleaseGateMark;
  /** A gate on a person's stored card: the Inbox item it opens (`questions:<id>`). */
  card?: string | null;
  /**
   * A Production approver's approval (AFK-14586): a stored Delivery's, or
   * one once it is asked for. Each reader's cut words it as theirs or as the
   * Production approvers' (`releasesSeenBy`). `changes` marks a step's
   * `changes` gate (AFK-14591), whose label names the change kept for it.
   */
  approval?: "stored" | "asked" | "changes";
  /** A gate waiting on a role's verdict (AFK-9443): the role's page it opens, never the Inbox, since it isn't the reader's. */
  href?: string | null;
  /** afk's own "a Production approver's Install now": the version panel's Install now press (AFK-5520). */
  install?: boolean;
  /**
   * Unmet, and a Production approver may override it on the move's delivery
   * (AFK-1661): the grid's gate line carries Override.
   */
  overridable?: boolean;
  /** Lines under it in a move's sheet, where the gate isn't a chain line: a failed delivery's why, past its first line (AFK-7276). */
  lines?: string[];
}

/**
 * What a hub's Install now waits on (AFK-4353): the prepared delivery's unmet
 * chain-step lines, and each as a gate with the delivery an Override on it
 * acts on (AFK-6183).
 */
export interface InstallWaits {
  waits: string[] | null;
  waitGates?: ReleaseGate[];
  overrideOn?: { productId: string; deliveryId: string };
  /**
   * Present while the chain step before the release target is unmet, which
   * no override lifts (AFK-6850): where the prepared release has got to on
   * staging. Install now isn't drawn while it is.
   */
  staging?: PreparedStaging | null;
  /** Where the step's judgement couldn't be read (AFK-9207): when afk reads it again. `waits` is null then. */
  gatesUnread?: { retryAt: string };
}

/** The prepared release as Releases already holds it (`hubTrain`'s `prepared`): what Install now's staging line reads from, so a look reads neither the builds nor the delivery again (AFK-6850). */
export interface PreparedOnHub {
  deliveryId: string;
  deployCommit: string | null;
  state: string;
  /** Who prepared it: the ops manager, afk itself (AFK-9441), or null for a person's Prepare before AFK-5520 took it off the hub. */
  by?: PreparedBy;
}

/** Who prepared a hub release, from its evaluation's job (`preparedBy`): the ops manager, afk itself (AFK-9441), or null for a person's Prepare. */
export type PreparedBy = "ops_manager" | "afk" | null;

/** Where a prepared hub release has got to on a staging step before the release target (AFK-6850). */
export type StagingAt = "waiting" | "woken" | "evaluating" | "delivering" | "delivered" | "failed" | "refused" | "declined" | "interrupted";

/** A prepared release's way through staging: the staging target the release target waits on, the prepared afk-deploy commit, and where it has got to. */
export interface PreparedStaging {
  target: string;
  commit: string;
  at: StagingAt;
  /** afk prepared it, so afk delivers the staging step too (AFK-9441), not the ops manager. */
  byAfk?: true;
}

/** One place on a row's path: the workshop, then each chain step. */
export interface ReleasePlace {
  key: string;
  /** "Workshop", "stg", "hub", "cells". */
  label: string;
  /** "afk's main", "moves on your approval". */
  line: string;
  /** A step that moves on a Production approver's approval (AFK-14586), which each reader's cut words as theirs or the group's. */
  onApproval?: true;
  health: "healthy" | "starting" | "down" | "unknown" | null;
  /** Open ↗, where the place is reached on the web. */
  url: string | null;
}

/** The version at one place on one row. */
export interface ReleaseCell {
  /** A commit (full or short), "build 214", "afk-cell 0.1.55"; null where nothing is here yet. */
  version: string | null;
  /** Whether `version` is a commit, drawn short and in mono. */
  commit: boolean;
  /** Since when it has been here. */
  at: string | null;
  /** A line under it: "acme, globex and fixture". */
  line: string | null;
  /** Where nothing is here: "Not here yet", "Off". */
  empty: string | null;
  /** The train's build of the workshop's commit, while it builds (afk on a hub). */
  building: { sha: string; startedAt: string; typicalMs: number | null } | null;
  /**
   * Where the place runs whatever the place before names, by itself, so its
   * version isn't a commit to read (afk's cells on a hub, AFK-1726): true
   * once everything there has caught up, false while some is behind.
   */
  follows?: boolean;
  /** Where the accepted Ops policy names this place with `serves:` (AFK-2876): it serves people. */
  serves?: boolean;
}

/** What waits to move between two places, and its gates. */
export interface ReleaseMove {
  /** The next version, or null where nothing waits. */
  version: string | null;
  /** Whether `version` is a commit, drawn short and in mono. */
  commit: boolean;
  gates: ReleaseGate[];
  /** Where no version waits, or none is asked for: "nothing new", "not asked for". */
  quiet: string | null;
  /**
   * Why nothing moves, in words that stand alone ("not asked for", "each cell
   * upgrades to the chart the hub names"); null where a version moves, or
   * the place before holds nothing new or nothing at all.
   */
  reason: string | null;
  /** The delivery that carries it, where one was evaluated or runs. */
  deliveryId: string | null;
  /**
   * Where nobody has asked to deliver it (AFK-1803): the place before has
   * moved on, so its gates show, but it isn't on its way. Absent where a
   * delivery of it was asked for, or a release waits to be installed.
   */
  unasked?: true;
  /**
   * Where its gates aren't a fresh reading (AFK-1672): they are being read
   * again, and `readAt` is when the reading shown was taken, or null where
   * the first is still on its way. Absent where they are fresh.
   */
  refreshing?: { readAt: string | null };
  /**
   * Where its gates' judgement couldn't be read (AFK-9207): its last read
   * failed and no good reading answers for it, and `retryAt` is when afk
   * reads it again. The gates shown, if any, are the delivery's record.
   */
  gatesUnread?: { retryAt: string };
  /**
   * The commit of the code its version runs, where that is another repo's
   * than `version`'s: a registry target's afk commit, which its release file
   * names at the installation commit it moves (AFK-12419), or the commit a
   * pinned step's `source.pin` names there (AFK-12799), so a release of afk
   * finds the move that waits on it. Absent elsewhere.
   */
  runs?: string;
}

/**
 * A move opened on Releases (AFK-1660, the opened-move board of
 * AFK-1626's design): its gates as evidence lines, what waits on it, and
 * the commits it carries. Read by `readMove`; it writes nothing.
 */
export interface ReleaseMoveSheet {
  /** The row and the move's place in it: `moves[index]`, from `places[index]` to `places[index + 1]`. */
  row: string;
  index: number;
  name: string;
  from: string;
  to: string;
  version: string;
  /** What the place moved onto runs now, or null where it has nothing. */
  here: string | null;
  /** "38 commits since e8d2c44, which prd runs now." */
  line: string;
  gates: ReleaseSheetGate[];
  /** Where the gates are its delivery's record rather than read now: when it was evaluated. */
  recordedAt: string | null;
  /** The delivery the gates' Override acts on. */
  deliveryId: string | null;
  /**
   * Where its gates aren't a fresh reading (AFK-4290), as a move's are: the
   * sheet paints what it holds, and the nudge that lands the reading fills it in.
   */
  refreshing?: { readAt: string | null };
  /** Where its gates' judgement couldn't be read, as a move's (AFK-9207): when afk reads it again. */
  gatesUnread?: { retryAt: string };
  /** Todos resting until this move happens: a parked Do's delivery wait, or a todo's own (AFK-1650). */
  waiting: { todoId: string; ref: string; title: string; how: "parked" | "waits"; words: string }[];
  /** Other things released the record ties to this move, such as the App Store build a floor gate is held against. */
  links: { row: string | null; name: string; words: string }[];
  /** The commits between `here` and `version`, with their verdicts; null where they can't be read, and `carriesWhy` says why. */
  carries: ReleaseEvidence | null;
  carriesWhy: string | null;
  /**
   * The place's rollbacks over the last 30 days, newest first, at most five
   * (AFK-5511): each delivery back to a version it ran before, afk's own and a
   * session's, until Deployments' History draws them (AFK-5512).
   */
  rollbacks: ReleaseRollback[];
}

/** One rollback of a place, as the move sheet lists it. */
export interface ReleaseRollback {
  deliveryId: string;
  /** The version it went back to, and the one it left. */
  version: string;
  from: string | null;
  /** When it ended, or was asked for where it hasn't. */
  at: string;
  /** "afk", "the ops manager". */
  by: string;
  /** "rolled back", "waits on the ops manager's call and your approval"… */
  state: string;
  /** An evaluated rollback, waiting on a Production approver's approval: each reader's cut words whose (AFK-14591). */
  onApproval?: boolean;
  /** Why: afk's breach line, or the session's own words. */
  why: string | null;
}

/** One gate of an opened move: the grid's gate, with its whole reading. */
export interface ReleaseSheetGate extends ReleaseGate {
  /** The line its evidence records: "soaked 17h of the policy's 24h: 7h to go". */
  reading: string;
  /** Lines under it: commits without a verdict, the calls read. */
  lines: string[];
  /** Whether a Production approver may override it here: an unmet, overridable line of an evaluated delivery. */
  overridable: boolean;
  override: { by: string; reason: string; at: string } | null;
}

/**
 * One place as one row has it (AFK-2012): what the row calls it, the target
 * a move onto it delivers, and how whether its version carries a commit is
 * read (`placeCarries`): as that target runs it, as a commit of one repo, as
 * the place before, or not at all.
 */
export interface ReleaseRowPlace {
  /** "Workshop", "stg", "hub": a one-step row's own target where its heading's place says "Its target". */
  name: string;
  /** The delivery target this place is, where it is one. */
  target: string | null;
  carries: { by: "target"; target: string } | { by: "commit"; repo: string } | { by: "follows" } | { by: "none" };
}

/** One thing a product releases: a delivery chain's artefact, a target, or the product. */
export interface ReleaseRow {
  key: string;
  name: string;
  /** What it is, in a few words. */
  line: string | null;
  /** The repo whose main its workshop is, or null where it has none. */
  repo: string | null;
  /** The delivery chain it is, where it is one. */
  chain: string | null;
  /** The repos whose commits it releases: its own, and those its targets run through a pin or as images. */
  takes: string[];
  /** One per place of its group, as this row has it. */
  places: ReleaseRowPlace[];
  /** One per place of its group. */
  cells: ReleaseCell[];
  /** One fewer than its cells: `moves[i]` is between place i and place i + 1. */
  moves: ReleaseMove[];
  /** Some gate waits on a person. */
  waitsOnYou: boolean;
  /** Some version waits to move. */
  onTheWay: boolean;
}

/** Rows that share a path, under one heading. */
export interface ReleaseGroup {
  key: string;
  heading: string;
  places: ReleasePlace[];
  rows: ReleaseRow[];
}

/**
 * What a look at Releases or Deployments answers while the first reading
 * after a boot is still under way (AFK-5438): that reading takes from 11.6 s
 * to past the door's 15 s cut on the hub, so a look waits a bound well
 * inside it and answers this, and the server nudges once the reading is in.
 * It never stands in for not found: a product or version afk doesn't have
 * is still answered 404.
 */
export interface StillReading {
  reading: true;
  productId: string;
  productName: string;
}

/** Whether a look met the first reading still under way. */
export const isReading = (x: object): x is StillReading => "reading" in x && x.reading === true;

/**
 * What a look at Releases or Deployments answers where the first reading
 * after a boot failed, with nothing good kept (AFK-8806): the failure stands
 * a minute, and `retryAt` is when afk reads it again, which the first look
 * after it starts. The page says it couldn't be read and asks again then.
 */
export interface ReadingUnread {
  unread: true;
  productId: string;
  productName: string;
  /** When afk reads it again, as an ISO time. */
  retryAt: string;
}

/** What a look answers in place of the reading: still being read, or its first read failed. */
export type ReleasesWaiting = StillReading | ReadingUnread;

/** Whether a look met a first reading that failed. */
export const isUnread = (x: object): x is ReadingUnread => "unread" in x && x.unread === true && "retryAt" in x;

/** Whether a look met no reading: one still under way, or one whose first read failed. */
export const isWaiting = (x: object): x is ReleasesWaiting => isReading(x) || isUnread(x);

/**
 * The query a page that draws `StillReading` adds to its look (AFK-5438's
 * Verify, F1): a tab still on the release before reads every 200 as the
 * whole payload, so only a look that asks gets it as 200, and any other a
 * 503 with the same JSON, which that tab's reader passes over, keeping its
 * Loading line until the nudge.
 */
export const SAYS_READING = "reading=say&unread=say";

/** Whether a look asked for `StillReading` as 200. */
export const saysReading = (q: URLSearchParams) => q.get("reading") === "say";

/**
 * Whether a look can read `ReadingUnread` (AFK-8806's Verify, F1): the
 * release before sends `reading=say` alone and knows only `StillReading`,
 * so a page drawing the failure asks with `unread=say` too, in
 * `SAYS_READING`, and any other look is answered `StillReading`.
 */
export const saysUnread = (q: URLSearchParams) => q.get("unread") === "say";

/** The status a `StillReading` answer goes with: 200 to a look that asked for it, else 503. */
export const readingStatus = (q: URLSearchParams) => (saysReading(q) ? 200 : 503);

/** A look's answer while the first reading of this product is under way. */
export const stillReading = (product: { id: string; name: string }): StillReading => ({ reading: true, productId: product.id, productName: product.name });

/** A look's answer where the first reading of this product failed: unread until `retryAt`. */
export const readingUnread = (product: { id: string; name: string }, retryAt: string): ReadingUnread => ({ unread: true, productId: product.id, productName: product.name, retryAt });

/** The answer for a reading `keep` gave none of: unread where its first read failed lately (`retryAt`), else still being read. */
export const waitingOf = (product: { id: string; name: string }, retryAt: string | null): ReleasesWaiting => (retryAt ? readingUnread(product, retryAt) : stillReading(product));

/** Releases at product scope (AFK-1659): every thing the product releases, by place. */
export interface ReleasesPayload {
  productId: string;
  productName: string;
  /** Where its rows came from: its chains (and targets in none), its targets alone, or neither. */
  source: "chains" | "targets" | "product";
  /** Whether afk knows any place past main: a chain, a target or a health URL (AFK-1662). */
  placed: boolean;
  groups: ReleaseGroup[];
  /** Why `.afk/environment.yaml` can't be read, where it can't. */
  environmentError: { repo: string; error: string } | null;
  /** The places the accepted Ops policy names with `serves:` (AFK-2876), which its cells mark. */
  serves: string[];
}

/* ---------- Releases by version (AFK-5513) ---------- */

/** The rungs a version climbs, in order: built, then the places on each rung of its group. */
export type VersionRungName = "built" | PlaceRung;

/**
 * Where a version is on one rung:
 * - `done`: it reached the rung (`at`), and `until` where another has since replaced it there;
 * - `doing`: under way there: building, or a delivery running;
 * - `waiting`: a delivery of it was evaluated there and waits on its gates;
 * - `refused`: its build failed, or a delivery of it there was refused, declined or failed;
 * - `rolled-back`: it reached the rung, and a delivery back to a version the place ran before took it out (`until`);
 * - `none`: it hasn't reached the rung;
 * - `absent`: the group has no place on the rung.
 */
export type VersionRungState = "done" | "doing" | "waiting" | "refused" | "rolled-back" | "none" | "absent";

export interface VersionRung {
  state: VersionRungState;
  /** When it reached, began, or was refused there. */
  at: string | null;
  /** When it left the rung, where it did. */
  until: string | null;
  /** A line under the mark: "a journey failed", "brought back by a rollback"; on a waiting rung, what it waits on after "Waits" ("on the Security lead's verdict"), null for its gates (AFK-9690). */
  line: string | null;
}

/** How a version's row reads at a glance, and the chip it counts under. */
export type VersionTone = "moving" | "refused" | "rolled-back" | "released" | "settled";

/** One version of a group: a commit of its repo, and how far it has climbed. */
export interface VersionRow {
  /** `<repo>@<sha>`. */
  key: string;
  repo: string;
  /** The whole commit. */
  sha: string;
  /** When it was built, or first delivered anywhere. */
  at: string;
  /** How many todos it carries since the version before it; null where that can't be read. */
  carries: number | null;
  /** When its build ended, in the release train's group (AFK-12339); null elsewhere, and where its build isn't read. Absent only on a row built by hand. */
  builtAt?: string | null;
  rungs: Record<VersionRungName, VersionRung>;
  /** By rung, where its place took it or waits to take it: the versions between what that place ran before it and it, which the place never ran (AFK-12339). A rung with none is absent, as the whole is on a row built by hand. */
  alsoTakes?: Partial<Record<PlaceRung, AlsoTaken[]>>;
  /** One line on where it stands: "In production. Released once its fresh install passes". */
  stands: string;
  tone: VersionTone;
}

/** A version a place takes with another, never having run it (AFK-12339). */
export interface AlsoTaken {
  key: string;
  sha: string;
  carries: number | null;
}

/** A todo a release carries, as the list and its todos parameter give it (AFK-12339). */
export interface ReleaseTodo {
  ref: string;
  title: string;
  kind: string | null;
  /** The commit its landing put on main, and when it landed. */
  sha: string;
  landedAt: string | null;
}

/** How many of the newest moving release's todos the list carries (AFK-12339): the rest come from the todos parameter. */
export const RELEASE_TODOS_LISTED = 8;

/**
 * What keeps staging from taking the newest build (AFK-12339), where something
 * does: a delivery to staging under way, staging holding a release the next
 * step hasn't taken, staging holding one afk soaks again `from` an instant
 * after a spell crossed its targets (AFK-12235), the ops manager's release
 * hold with its own why, or Delivery items in the release target's cluster
 * that alone hold afk's own prepare (AFK-14846), longest holding first.
 * Where staging holds a release, `items` are the stored Delivery items that
 * alone hold afk's promotion of it to the release target (AFK-15253),
 * longest holding first, absent where none does.
 */
export type NextHold =
  | { kind: "running" }
  | { kind: "holds"; key: string; sha: string; items?: HoldingItem[] }
  | { kind: "soaking-again"; key: string; sha: string; from: string; items?: HoldingItem[] }
  | { kind: "release-hold"; why: string }
  | { kind: "item"; items: HoldingItem[] };

/** A Delivery item holding afk's own prepare (AFK-14846), by its delivery. */
export interface HoldingItem {
  delivery: string;
  target: string;
  version: string;
  /** When afk's promotion first found it holding a build it would otherwise prepare, or, on staging's held release, the release it would otherwise promote. */
  since: string;
  /** The stored item's id; null for one live in its asker's conversation. */
  item: string | null;
}

/**
 * Where a stored Delivery item holds afk's next release (AFK-14846), as its
 * pane in the Inbox says it: since when, and, where it holds afk's
 * promotion of the release staging holds (AFK-15253), that release and the
 * rung of the release target it waits to reach, null where that has none.
 */
export interface ReleaseWait {
  since: string;
  promotion?: { repo: string; sha: string; rung: PlaceRung | null };
}

/** The newest build of the release train's repo, as the next release names it. */
export interface NextBuild {
  sha: string;
  state: "building" | "built" | "failed" | "interrupted";
  /** When it started, where it builds; when it ended otherwise. */
  at: string;
  /** Where it failed or was interrupted, the first line of why. */
  why: string | null;
}

/** A group's next release (AFK-12339): what has landed on main since its newest release. */
export interface NextRelease {
  /** `next:<group>`, as the todos parameter names it. */
  key: string;
  /** How many todos landed on main since the group's newest release; null where that can't be read. */
  carries: number | null;
  /** The train's newest build; null outside the train's group. */
  build: NextBuild | null;
  /** In the train's group, what keeps staging from taking the newest build, null where nothing does; absent elsewhere, and while it is still being read. */
  hold?: NextHold | null;
}

/** One group's versions: the places built from one commit, which move together (AFK-5506). */
export interface VersionGroup {
  /** The group's name, as its targets' places name it. */
  name: string;
  /** Whether the hub's release train promotes it: the installation's, sent only to an Admin at All clients (AFK-1723). */
  train: boolean;
  versions: VersionRow[];
  /** How many of the group's versions in the whole window each chip holds, where a look cut them to a page (AFK-9410). */
  counts?: Record<VersionsShow, number>;
  /** How many older versions, under the chip the look asked for, follow those in `versions` (AFK-9410). */
  more?: number;
  /** Its next release, where a read gave it (AFK-12339). */
  next?: NextRelease | null;
  /** The newest moving version's first `RELEASE_TODOS_LISTED` todos, newest first, where it has one (AFK-12339). */
  todos?: { key: string; todos: ReleaseTodo[] } | null;
}

/** The chips Releases by version narrows its list by, and the tones each holds (null: every tone). */
export type VersionsShow = "all" | "moving" | "refused" | "released";

export const VERSIONS_SHOWS: Record<VersionsShow, VersionTone[] | null> = {
  all: null,
  moving: ["moving"],
  refused: ["refused", "rolled-back"],
  released: ["released"],
};

/** How many versions of each group a look reads at a time: it asks for a multiple of it, Show older the next (AFK-9410). */
export const VERSIONS_PAGE = 100;

/** The most versions a look may ask for, far past any window's: a `shown` beyond it reads as the first page. */
const SHOWN_MOST = 100_000;

/** How many versions of each group a look asks for: its `shown`, a whole number of pages of `VERSIONS_PAGE`, at least one. */
export function versionsShownAsked(shown: string | null): number {
  const n = Number(shown);
  return Number.isFinite(n) && n > VERSIONS_PAGE && n <= SHOWN_MOST ? Math.ceil(n / VERSIONS_PAGE) * VERSIONS_PAGE : VERSIONS_PAGE;
}

/** The chip a look asks for: its `show` where it names one, else All. */
export function versionsShowAsked(show: string | null): VersionsShow {
  return show !== null && Object.hasOwn(VERSIONS_SHOWS, show) ? (show as VersionsShow) : "all";
}

/** Whether a version shows under a chip. */
export const showsUnder = (show: VersionsShow, v: Pick<VersionRow, "tone">) => VERSIONS_SHOWS[show]?.includes(v.tone) ?? true;

/**
 * A look's page of each group (AFK-9410): the newest `shown` of the
 * versions the chip holds, how many of the whole window each chip holds,
 * and how many older ones follow, so the answer stays flat however busy
 * the window was.
 */
export function versionsPage<T extends { groups: VersionGroup[] }>(payload: T, show: VersionsShow, shown: number): T & { shown: number } {
  return {
    ...payload,
    shown,
    groups: payload.groups.map((g) => {
      const counts = Object.fromEntries((Object.keys(VERSIONS_SHOWS) as VersionsShow[]).map((c) => [c, g.versions.filter((v) => showsUnder(c, v)).length])) as Record<VersionsShow, number>;
      const under = g.versions.filter((v) => showsUnder(show, v));
      return { ...g, versions: under.slice(0, shown), counts, more: Math.max(0, under.length - shown) };
    }),
  };
}

/** Releases at product scope (AFK-5513): each group's versions, newest first. */
export interface VersionsPayload {
  view: "versions";
  productId: string;
  productName: string;
  groups: VersionGroup[];
  /** Whether any of the product's targets declares a place. */
  placed: boolean;
  /** Where the reading is older than it should be and being read again. */
  refreshing?: { readAt: string } | null;
  /** How many versions of each group the look was answered with at most, where the route cut them to a page (AFK-9410). */
  shown?: number;
  /** The release a `?v=<commit>` look named (AFK-12339): its group, its key (a next release's `next:<group>`), the todo whose landing is that commit, and every todo it carries. */
  opened?: OpenedRelease;
}

/** A release `?v=<commit>` resolved to (AFK-12339). */
export interface OpenedRelease {
  group: string;
  key: string;
  /** Where the commit is a landing's between two releases, its todo and the commit. */
  marked: { ref: string; sha: string } | null;
  todos: ReleaseTodo[];
}

/** One release's todos, from the todos parameter (AFK-12339). */
export interface ReleaseTodos {
  view: "todos";
  key: string;
  /** Whether it is of the release train's group, cut as the list cuts that group. */
  train: boolean;
  todos: ReleaseTodo[];
  refreshing?: { readAt: string } | null;
}

/** One product's row on Releases at a client or at All clients: its newest moving version. */
export interface VersionsAcrossRow {
  productId: string;
  slug: string;
  name: string;
  clientName: string;
  /** Its newest moving version, else its newest; null where it has none. */
  version: VersionRow | null;
  /** "2 more moving · 1 refused today", or why it has no versions. */
  line: string;
  /** Where its read failed, why. */
  unread?: string | null;
  /** Where its first reading after a boot is still under way (AFK-5438). */
  reading?: boolean;
  /** Where its first reading after a boot failed, when afk reads it again (AFK-8806). */
  retryAt?: string;
}

/** Releases at a client or at All clients: a row per product the person reaches. */
export interface VersionsAcrossPayload {
  rows: VersionsAcrossRow[];
}

/** A repo's last landing and its checks, for its line on Repos (AFK-637). */
export interface RepoLandingSummary {
  landingId: string;
  state: LandingState;
  at: string;
  sha: string | null;
  checks: { name: string; state: CheckRunState; output: string | null }[];
}

/**
 * A product's integration environment, as afk last deployed it (AFK-637).
 * It follows main, deployed by the lander after every landing. What runs in
 * it now is read live from the cluster; this row is what afk asked for and
 * how that went.
 */
export interface ProductEnvironment {
  id: string;
  productId: string;
  /**
   * Integration, a Do's own, `do-<ref>` (AFK-814), or a pinned copy,
   * `do-copy-<sha7>-<hex>` (AFK-1851), neither of which the card shows.
   */
  name: "integration" | `do-${string}`;
  /** Its namespace in afk's cluster; null for afk's own, a process on the Mac. */
  namespace: string | null;
  /** The commit it was last asked to run. */
  sha: string | null;
  state: EnvironmentState;
  /** What a deploy is doing now: building web, rolling out. */
  step: string | null;
  /** Each image by name, as its pull reference. */
  images: Record<string, string>;
  /** The tail of the last deploy's output. */
  output: string | null;
  /** Who asked: `landing`, `restart`, `start`. */
  requestedBy: string | null;
  startedAt: string | null;
  deployedAt: string | null;
  updatedAt: string;
  /** A pinned copy's holder (AFK-1851): `session:<id>` or `part:<name>`; null on every other environment. */
  holder: string | null;
  /** When a pinned copy was last used, which its idle clock reads; null on every other environment. */
  touchedAt: string | null;
  /**
   * The branch a following copy follows (AFK-5508), `s/<ref>/<branch>` on
   * afk's remote: a Do's own environment, redeployed at its head each time it
   * moves. Null on a copy pinned to one commit and every other environment.
   */
  follows: string | null;
  /** When the row was first made, which a redeploy keeps (AFK-5508); null on a row from before, read by its `startedAt`. */
  createdAt: string | null;
  /**
   * What its deploys asked its cell to install (AFK-11168), oldest first:
   * the last install that returned, and each asked since. Its pods may run
   * any of them, so the cell's Zot keeps them all while the row runs its
   * images. Empty on a row no deploy since has asked to install.
   */
  installs?: EnvironmentInstall[];
}

/**
 * One set of images a deploy asked an environment's cell to install
 * (AFK-11168): by the deploy, its commit, the release it took images from,
 * and each image by its pull reference, a copy's default toolchain included.
 */
export interface EnvironmentInstall {
  deploy: string;
  sha: string;
  release: string | null;
  images: Record<string, string>;
}

/**
 * Where a delivery may reach (AFK-636, ADR 0064): a delivered environment of
 * a product's — its stg, its prd, an infrastructure workspace. Declared in
 * the store by `set_target`, every write waiting on the user's card, because
 * a target says where a delivery reaches and with which credential, and no
 * landing may change that. What gets delivered (images, chart) still comes
 * from the product's `.afk/environment.yaml` at the version.
 *
 * A credential is a reference, never a secret: `openbao:delivery/…` on an
 * instance on OpenBao, or a path to a file on one without.
 */
export type DeliveryTargetSpec = (KubernetesTargetSpec | TerraformTargetSpec | TerraformJobTargetSpec | HelmTargetSpec | AppStoreTargetSpec | PublishTargetSpec | VercelTargetSpec | RegistryTargetSpec) & { place?: TargetPlace | null };

/** A place's rung on a product's release ladder (AFK-5506): staging gates production, and a version is released past production. */
export type PlaceRung = "staging" | "production" | "released";

/**
 * Where a target stands among the product's places (AFK-5506, part 3 of
 * AFK-5244's plan): the installation it belongs to, its rung on the ladder,
 * or none for a place outside it (a rehearsal), and its group, the places
 * built from one commit that move together. Installation and group are the
 * words Deployments heads its boxes and groups with, matched exactly.
 */
export interface TargetPlace {
  installation: string;
  rung: PlaceRung | null;
  group: string;
  /**
   * The address a person and a test reach the place at (AFK-5510): where a
   * staging place's rounds replay the product's journeys. Absent or null
   * where it names none, which holds `journeys-replayed` on staging.
   */
  url?: string | null;
}

/**
 * Another product's delivery target a cluster target hosts (AFK-1141):
 * a platform product's dev hosts another product's stg, its live every hosted prd.
 * A delivery to the cluster target reads the hosted target's chain, and
 * waits while its promotion is open or a window its step names is shut.
 * `product` is a product of the same client, by name or slug.
 */
export interface HostedTarget {
  product: string;
  target: string;
}

export interface KubernetesTargetSpec {
  kind: "kubernetes";
  /** The deploy pointer: a branch of one of the product's repos, which only deliveries move. */
  pointer: { repo: string; branch: string };
  /**
   * Who rolls the target out once its pointer moves: ArgoCD, following the
   * pointer in the git of record, or afk itself, rendering the product's
   * environment declaration into the target's namespace (a target with no
   * deploy tooling of its own, such as the integration tier's fixture).
   */
  sync:
    | { by: "argocd"; app: string; server: string; credential: string | null }
    | { by: "afk"; context: string; namespace: string; credential: string | null };
  /** The target's own registry, where the version's images are copied by digest; null where it builds none. */
  registry: { host: string; prefix: string; credential: string | null } | null;
  /** The target's own store of config and secrets, compared by name and hash, never by value. */
  config: TargetConfigStore | null;
  /**
   * A command listing the migrations a version would run (AFK-636's shape),
   * with the operations a destructive one needs on record. It runs in the
   * pointer repo, or, for a target naming `images`, in the images repo at
   * the commit named for `image`, one of `images.from`'s keys (AFK-11152).
   */
  migrations: { command: string; backup: string | null; rehearsal: string | null; image?: string | null } | null;
  /** Fetched once it is rolled out: a URL answering below 500. */
  health: string | null;
  /**
   * Images from another of the product's repos (AFK-1080): `repo` declares
   * them in its `.afk/environment.yaml`, and `from` says, per image, where
   * in the pointer repo's values the version names the commit it is built
   * at, as `<file>#<dotted.path>`. Absent or null: the pointer repo's own.
   */
  images?: { repo: string; from: Record<string, string> } | null;
  /**
   * The platform its nodes run (AFK-1195): every image a delivery builds for
   * it is built for this, never the builder's. Required on a declaration;
   * absent only on a target stored before AFK-1195, which a delivery that
   * builds images refuses.
   */
  platform?: ImagePlatform;
  /**
   * Build secrets (AFK-1168): per image, each BuildKit secret id its
   * Dockerfile mounts, mapped to a delivery secret's reference, never a
   * value. Mounted only in this target's own delivery builds of that image;
   * an environment's, a Do's and a check's builds take none.
   */
  buildSecrets?: Record<string, Record<string, string>> | null;
  /** Other products' targets this one's cluster hosts (AFK-1141); absent or null for none. */
  hosts?: HostedTarget[] | null;
}

/** A platform an image is built for: the architectures afk's builders and cells run. */
export type ImagePlatform = "linux/arm64" | "linux/amd64";

export interface TerraformTargetSpec {
  kind: "terraform";
  /** Terraform Cloud's API base, https://app.terraform.io unless it is another. */
  api: string;
  organization: string;
  workspace: string;
  /** The repo whose commit is delivered, and the directory in it the workspace plans (its root when null). */
  repo: string;
  directory: string | null;
  /** The team or organisation token, as a reference. */
  credential: string;
  /** The workspace's variables, compared by name and hash. */
  config: { source: string } | null;
  health: string | null;
  /** Other products' targets this one's cluster hosts (AFK-1141); absent or null for none. */
  hosts?: HostedTarget[] | null;
}

/**
 * A Terraform root applied by a Job in a cluster afk reaches with kubectl
 * (AFK-906): a hub's own infrastructure, `deploy/terraform/` run by
 * AFK-807's job as its workload identity. Evaluate runs the job to plan and
 * save the plan inside the cluster; execute runs it again to apply exactly
 * that saved plan; verify plans afresh and finds nothing to change.
 */
export interface TerraformJobTargetSpec {
  kind: "terraform-job";
  /** The repo whose commit is delivered, and the root's directory in it. */
  repo: string;
  directory: string;
  /** Where the job runs: a kubectl context and the job's namespace. */
  context: string;
  namespace: string;
  /**
   * The cluster the root changes, by the context its helm and kubernetes
   * targets name (AFK-2419): its deliveries then take their turn with
   * theirs, and a card on one holds the others. Absent or null where it
   * changes no cluster afk delivers to (a cloud's IAM): a scope of its own.
   */
  cluster?: string | null;
  /** A kubeconfig, as a reference; null for afk's own kubeconfig. */
  credential: string | null;
  health: string | null;
  /**
   * Code from another of the product's repos (AFK-1049): an installation
   * repo's root whose modules are afk's. `pin` is a file in the delivered
   * repo holding the commit of `repo` it runs, which must be on that repo's
   * main; `paths` of `repo` at that commit are packed beside the root, as
   * `<repo>.tgz` under the prefix `<repo>/`. Absent or null: the root's own
   * repo alone.
   */
  source?: TargetSource | null;
  /** Other products' targets this one's cluster hosts (AFK-1141); absent or null for none. */
  hosts?: HostedTarget[] | null;
  /**
   * A file in the root pinning the changes a plan may make (AFK-7276), one
   * `<actions> <address>` line each, as afk-deploy's terraform/apply.sh reads
   * them: a saved plan that changes anything is kept, and applied, only
   * where its changes match the file at the delivered commit. Absent or null
   * for none.
   */
  expectedChanges?: string | null;
}

/** Another repo's code a target runs, at the commit a file in the delivered repo names (AFK-1049). */
export interface TargetSource {
  repo: string;
  pin: string;
  /** terraform-job only: what of `repo` the job's source carries. */
  paths?: string[];
}

/**
 * Helm releases installed by a script in the product's repo (AFK-906): a
 * hub's chart, or the cluster-base bundle under it. The script at the
 * version is run with `AFK_DELIVERY_MODE=diff` to print what it would
 * install, which afk diffs against the cluster for the change set, and with
 * `AFK_DELIVERY_MODE=apply` to install it.
 */
export interface HelmTargetSpec {
  kind: "helm";
  repo: string;
  /**
   * The script and its arguments: `deploy/hub/install.sh hub`. The script is
   * a path in `source.repo` where there is a source, else in `repo`; it runs
   * in `repo`'s checkout, so its arguments are paths there.
   */
  script: string;
  context: string;
  credential: string | null;
  health: string | null;
  /**
   * The script from another of the product's repos (AFK-1049): an
   * installation repo's targets run afk's install scripts at the commit its
   * `pin` file names, which must be on that repo's main. Absent or null: the
   * script is `repo`'s own.
   */
  source?: TargetSource | null;
  /**
   * The images it runs, where another repo builds them (AFK-1912): `from`
   * says, per image, where in the delivered repo the version names the
   * commit of `repo` it is built at, as `<file>#<dotted.path>` (a hub's
   * `hub/release.json#commit`). A wait on `repo` is met only once the pin
   * and every image carry it, since a delivery can move the pin alone.
   * Absent or null: what it runs is the pin's alone.
   */
  images?: { repo: string; from: Record<string, string> } | null;
  /** Other products' targets this one's cluster hosts (AFK-1141); absent or null for none. */
  hosts?: HostedTarget[] | null;
  /**
   * Where the apply runs (AFK-1932): absent or null, in afk's own process;
   * else as a Job in the target's cluster, so a delivery that rolls the afk
   * running it (a hub's own `hub`) carries on through the roll, and the afk
   * that comes up picks it up to verify. The Job runs in `namespace` as
   * `serviceAccount`, on the image and placement of the container `like`
   * names (`<namespace>/<deployment>/<container>`): afk's own server, which
   * carries the script's tools.
   */
  job?: HelmJob | null;
  /**
   * The cluster is on EKS (AFK-2146): afk writes the kubeconfig at each run,
   * assuming `roleArn` and reading the cluster's endpoint and CA from EKS, so
   * a rebuilt cluster is reached as it is now. `credential` is then an IAM key
   * (`aws_access_key_id`, `aws_secret_access_key`), or absent, or holds
   * neither, where afk itself runs on a web identity AWS trusts
   * (AWS_WEB_IDENTITY_TOKEN_FILE). Never with `job`. Absent or null: the
   * credential is a kubeconfig.
   */
  eks?: EksReach | null;
  /**
   * Where a hub's release comes from when no cell in its own cluster built
   * it (AFK-2146): another of the product's helm targets running
   * `deploy/hub/install.sh`, named by `from`. Before the script applies, afk
   * copies each digest the version's `hub/release.json` names that this
   * hub's Zot lacks, from the Zot of the release's cell in that target's
   * cluster (where publish-release.py reads it for `from`), each side
   * reached through its own target's context and credential in afk's own
   * process, so no script holds both. Never with `job`. Absent or null: publish-release.py
   * copies from the release's cell, which must be in the hub's cluster.
   */
  release?: HelmRelease | null;
  /**
   * Other helm targets of the product whose clusters the script's run also
   * reaches (AFK-2146), as a cell's install reads the cluster of its hub over
   * HUB_KUBE_CONTEXT: each one's kubeconfig is written as that target is
   * delivered (its credential's kubeconfig, or built from EKS), and the
   * script's KUBECONFIG lists them after the target's own, so kubectl and
   * helm merge them and the script's `--context` picks each. afk's own calls
   * reach the target's cluster alone. Each has a context of its own, apart
   * from the target's and each other's. Never with `job`. Absent or null:
   * the run reaches the target's own cluster alone.
   */
  alsoReach?: string[] | null;
}

/** A hub's release copied from another helm target's hub Zot (AFK-2146). */
export interface HelmRelease {
  from: string;
}

/** An EKS cluster a helm target reaches, and the IAM role afk assumes for it (AFK-2146). */
export interface EksReach {
  cluster: string;
  region: string;
  roleArn: string;
}

/** A helm target's in-cluster apply (AFK-1932). */
export interface HelmJob {
  namespace: string;
  serviceAccount: string;
  like: string;
}

/**
 * App Store Connect, for TestFlight (AFK-645): the version is archived on a
 * Mac of afk's at the next build number, signed with the distribution
 * identity the target names (fetched for that job alone, deleted after),
 * and uploaded with App Store Connect's key, or only validated where
 * `upload` is false. Verified once App Store Connect has processed it.
 */
export interface AppStoreTargetSpec {
  kind: "app-store";
  /** App Store Connect's API base, https://api.appstoreconnect.apple.com unless it is another. */
  api: string;
  /** The app, by its bundle id. */
  bundleId: string;
  /** The repo whose commit is archived, and how: its project or workspace, scheme and configuration, and the steps run first. */
  repo: string;
  project: string | null;
  workspace: string | null;
  scheme: string;
  configuration: string;
  steps: string[];
  /** An Xcode version the Mac must have, "26.3". */
  xcode: string | null;
  /** The distribution identity (key, certificate, profiles), as a reference. */
  identity: string;
  /** App Store Connect's key, as a reference. */
  apiKey: string;
  /** Delivery secrets the steps read as files, by variable (a seed bundle's signing key). */
  files: Record<string, string> | null;
  /** False: validate with App Store Connect and upload nothing. */
  upload: boolean;
}

/**
 * A public repo that a repo's main is published to (AFK-1652): the version is
 * pushed to `to`'s `branch` as afk's App, fast-forward only, once the public
 * guard has read its whole tree and the messages of the commits it carries.
 * No credential: the App's reach extends to a declared publish target's repo.
 * `to` is `owner/repo` on GitHub, or `stub://owner/repo` on the integration
 * tier and in tests, a bare repo under afk's home.
 */
export interface PublishTargetSpec {
  kind: "publish";
  /** The product repo whose main is published, marked public. */
  repo: string;
  /** The public repo: `owner/repo` on GitHub. */
  to: string;
  /** The public repo's branch the version is pushed to. */
  branch: string;
}

/**
 * An outside OCI registry that a released version of afk is copied to
 * (AFK-12419): the version is a commit of `repo`, an installation repo, and
 * the release copied is the one its `from` helm target's release file names
 * at that commit (`hub/release.json`), read from `from`'s hub Zot. Every
 * image, the cell chart the version runs and each one's cosign signature go
 * by digest, unchanged, to `<host>/<prefix>/<name>`, with a version index
 * beside them at `<prefix>/release`, naming the public repo the product's
 * `publish` target publishes to as its source. `images` names where the version names
 * the afk commit it runs, as a helm target's do, so a wait on afk reads it.
 * A loopback `host` (`127.0.0.1:<port>`, `localhost`) is the integration
 * tier's and the suite's stand-in registry alone, as `registryProblem` holds it.
 */
export interface RegistryTargetSpec {
  kind: "registry";
  /** The repo whose commit is the version: the installation repo the `from` target delivers. */
  repo: string;
  /** The helm target installing a hub whose release file and Zot the copy reads. */
  from: string;
  /** Where the version names the afk commit of the release it copies. */
  images: { repo: string; from: Record<string, string> };
  /** The registry's host, as an image reference names it: ghcr.io. */
  host: string;
  /** The path every artefact goes under: afk-releases/afk. */
  prefix: string;
  /** The account the registry signs in, by its login; null where it takes the token alone. */
  user: string | null;
  /** The token, a delivery secret's reference. */
  token: string;
}

/**
 * A Vercel project's environment (AFK-6274, ADR 0064's seventh kind): the
 * version's tree, or its `directory`, is uploaded from afk's remote and built
 * by Vercel with the environment's own variables, so staging and production
 * are one commit built twice. Reached with the token of afk's Vercel
 * integration for the team, a delivery secret. `api` is
 * https://api.vercel.com, or `stub://vercel` on the integration tier and in
 * tests.
 */
export interface VercelTargetSpec {
  kind: "vercel";
  /** Vercel's REST API base. */
  api: string;
  /** The repo whose commit is uploaded. */
  repo: string;
  /** The app's directory in the repo; null for the repo's root. */
  directory: string | null;
  /** The Vercel team's slug, as its dashboard shows it. */
  team: string;
  /** The project's name. */
  project: string;
  /** `production`, or a custom environment's slug. */
  environment: string;
  /**
   * A delivery secret's reference, read only while the client has no
   * connection to the team (AFK-9817): the target delivers through its
   * `deliver` use of that connection.
   */
  credential?: string;
  /** A URL that answers once the deployment serves; null for none. */
  health: string | null;
}

/** Where a target's config lives, the delivery secret holding what it should be, and (for a vault) the target's own identity that writes it. */
export type TargetConfigStore =
  | { store: "kubernetes-secret"; name: string; source: string }
  | { store: "key-vault"; vault: string; source: string; credential: string };

export interface DeliveryTarget {
  id: string;
  productId: string;
  name: string;
  spec: DeliveryTargetSpec;
  createdAt: string;
  updatedAt: string;
}

/**
 * Install now's evidence (AFK-1143; AFK-1751 moved it to the two lines a
 * chain step reads): how each commit it would install is verified, read as
 * the `verified` gate reads its range, and the range review's line. Shown
 * beside the commits; it refuses nothing.
 */
export interface ReleaseEvidence {
  /** The `verified` line over the whole range: "12 commits since 65c6fda: 11 verified at their Do, 1 read by the range review". */
  line: string;
  /** The range review's line, with how far its newest review read where it stops short of the tip. */
  range: { label: string; met: boolean; detail?: string[] };
  /** Both lines met. */
  ok: boolean;
  /** Full shas, newest first; the panel's abbreviated ones are prefixes. */
  commits: { sha: string; subject?: string; todo?: string | null; at?: string; how: VerifiedHow; note?: string }[];
  /** A release Verify is reading the range now. */
  reviewing: boolean;
  /** No review covers the range and none is under way: Review now asks one. */
  askable: boolean;
}

/**
 * How the `verified` gate counts one commit (AFK-1751): verified at its Do;
 * the lander's own export of the store; a role's pass recorded before
 * per-commit review retired; the lander's own commit of what a landing's
 * checks handed back (AFK-2564), which the range review reads; or left to the
 * range review, which reads it.
 */
export type VerifiedHow = "do" | "export" | "role" | "regenerated" | "range";

/**
 * Where a product's environment is (AFK-637, ADR 0063):
 * - `deploying`: a build and rollout are under way, for `sha`;
 * - `deployed`: it runs `sha`, rolled out and, where the file names one, healthy;
 * - `failed`: the last deploy failed, and `output` says how; what ran before may still be up;
 * - `stopped`: scaled to nothing by a stop (the run route's, since `stop_run` went with AFK-10070), until a start deploys it again;
 * - `interrupted`: afk, or the cell's agent, restarted under the deploy, so nothing judged the commit (AFK-2013).
 */
export type EnvironmentState = "deploying" | "deployed" | "failed" | "stopped" | "interrupted";

/** What lifts a hold: a todo landing on main or closing, whichever first; a todo closing; a target's next delivery ending delivered; or a time. */
export type ReleaseHoldUntil =
  | { kind: "lands"; ref: string }
  | { kind: "closes"; ref: string }
  | { kind: "delivered"; target: string }
  | { kind: "time"; at: string };

/** One hold on a product, as the ops manager set it. */
export interface ReleaseHold {
  until: ReleaseHoldUntil;
  /** One sentence on why, ending with its full stop: people read it on Releases, Deployments and the version pop-out. */
  why: string;
  setAt: string;
  /** The session that set it. */
  setBy: string | null;
  /**
   * A target hold's (AFK-9442): the delivery targets afk evaluates and
   * confirms none of while it stands. Absent on the hold on new releases.
   * Since AFK-9048 each target's row holds that target alone.
   */
  targets?: string[];
  /** When a target hold was lifted by hand (AFK-9048): its row stays, so its lift re-arms the step's Promote once. */
  liftedAt?: string;
}
