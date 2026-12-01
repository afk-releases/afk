/* ---------- Deployments (AFK-5512) ---------- */

import type { PlaceRung, ReleaseGate } from "./releases";

/**
 * Where a place stands, as its mark and the colour of its line: up to date
 * (green), under way (mauve), failed (red), rolled back (amber), or waiting,
 * with nothing here yet (muted).
 */
export type PlaceTone = "current" | "moving" | "failed" | "rolled-back" | "waiting";

/** One move of one place: a delivery as History lists it. */
export interface PlaceMove {
  /** The delivery it is. */
  id: string;
  at: string;
  target: string;
  /** The place's name as the page shows it. */
  place: string;
  rung: PlaceRung | null;
  /** Whether the target declares a place at all; History's No place yet chip counts those that don't. */
  placed: boolean;
  version: string;
  commit: boolean;
  /** The repo the version is a commit of, where it is one: "afk", "afk-deploy". */
  repo: string | null;
  /** "Delivered", "Rolled back: presses slowed to 2.6 s", "Refused: a journey failed". */
  what: string;
  tone: PlaceTone;
  /** Who moved it: "the ops manager", "afk, on a breach", "a Do". */
  by: string;
}

/** A place on Deployments: a delivery target, or what follows one (afk's cells following the hub). */
export interface DeploymentPlace {
  /** The target's name, or `follows:<target>` for a place that follows one. */
  key: string;
  /** The target it is, where it is one. */
  target: string | null;
  name: string;
  /** What it runs, short or whole; null where nothing is there yet. */
  version: string | null;
  commit: boolean;
  repo: string | null;
  /** Since when it has run that. */
  since: string | null;
  tone: PlaceTone;
  /** One line on where it stands: "Up to date", "afk 7c21d4e on its way: soak 2h of 24h". */
  line: string;
  /** A second line where there is one: "Dev Squad's cell at 0.2.230". */
  more: string | null;
  /** The version on its way here, and its gates, where one waits. */
  next: {
    version: string;
    commit: boolean;
    gates: ReleaseGate[];
    /** The delivery the gates' Override acts on. */
    deliveryId: string | null;
  } | null;
  /** Why nothing moves here, where nothing does: "nothing new", "each cell upgrades to the chart the hub names". */
  quiet: string | null;
  /** Where the Ops policy names it with `serves:` (AFK-2876). */
  serves: boolean;
}

/** One installation on one rung: the places it holds, in the order its chains run. */
export interface DeploymentBox {
  installation: string;
  places: DeploymentPlace[];
}

/** One rung of a group: staging, production or released. */
export interface DeploymentRung {
  rung: PlaceRung;
  boxes: DeploymentBox[];
}

/** What moves together: the places built from one commit, by installation on their rung. */
export interface DeploymentGroup {
  name: string;
  rungs: DeploymentRung[];
  /** The group's places with no rung: a rehearsal that takes a version only for a proof, or a public repo the Security lead publishes to (AFK-12418). */
  outside: DeploymentPlace[];
  /** "1 on its way, 12 up to date". */
  counts: string;
}

/** A repo's main and what follows it, before any rung. */
export interface LandedPlace {
  repo: string;
  /** Main's commit. */
  version: string | null;
  since: string | null;
  /** "afk's main". */
  line: string;
  url: string | null;
  /** The train's build of main, while it builds. */
  building: { sha: string; startedAt: string } | null;
}

/** How many of a product's moves History reads at a time: a look asks for a multiple of it, Show older the next (AFK-8984). */
export const HISTORY_MOVES = 300;

/** The most moves a look may ask for, far past any product's history: a `moves` beyond it reads as the first page, never a LIMIT past Postgres's range. */
const MOVES_MOST = 1_000_000;

/** How many moves a look asks for: its `moves`, a whole number of pages of `HISTORY_MOVES`, at least one. */
export function historyMovesAsked(moves: string | null): number {
  const n = Number(moves);
  return Number.isFinite(n) && n > HISTORY_MOVES && n <= MOVES_MOST ? Math.ceil(n / HISTORY_MOVES) * HISTORY_MOVES : HISTORY_MOVES;
}

/** Deployments at product scope: every place, where it stands now, and its moves. */
export interface DeploymentsPayload {
  productId: string;
  productName: string;
  landed: LandedPlace[];
  groups: DeploymentGroup[];
  /** Targets that declare no place yet, in the order their chains run. */
  unplaced: DeploymentPlace[];
  /** The newest moves, newest first: at most as many as the look asked, a multiple of `HISTORY_MOVES`. */
  history: PlaceMove[];
  /** Whether older moves follow those in `history`, which a look asking for more moves reads (AFK-8984). */
  historyMore: boolean;
}

/** What one rung of a product holds, as its row at All clients says it. */
export interface DeploymentsAcrossRung {
  rung: PlaceRung;
  places: number;
  /** The version most of its places run, short. */
  version: string | null;
  commit: boolean;
  tone: PlaceTone;
}

/** One product's row on Deployments at a client or at All clients. */
export interface DeploymentsAcrossRow {
  productId: string;
  slug: string;
  name: string;
  clientName: string;
  rungs: DeploymentsAcrossRung[];
  outside: number;
  unplaced: number;
  /** One line on where it stands: "Delivering hub", "Up to date · last move Thu 18:20", "Declares no places". */
  line: string;
  tone: PlaceTone;
  /** When its newest move was. */
  movedAt: string | null;
}

/** Deployments at a client or at All clients: a row per product the person reaches. */
export interface DeploymentsAcrossPayload {
  rows: DeploymentsAcrossRow[];
}
