/* ---------- a todo's journey (AFK-1663) ---------- */

import type { Standing } from "./activity";
import type { JourneyVerifyRound } from "./sessions";
import type { Actor, Whom } from "./jobs";

/**
 * One place on a thing released, as a todo's journey reads it: whether the
 * version there carries the todo's landed commit, and, at the first place
 * that doesn't, what the move there waits on.
 */
export interface JourneyPlace {
  label: string;
  /** The version here carries the landed commit. */
  reached: boolean;
  /** Since when the version here has been here, where it carries it. */
  at: string | null;
  /**
   * At the first place not reached: the move's first unmet gate, or why no
   * version carrying it is on its way ("not asked for"). `you` where that
   * gate waits on a person, `underWay` where it is counting or running.
   */
  next: { words: string; you: boolean; underWay: boolean } | null;
}

/** One thing released whose repo the todo's change landed in (AFK-1663). */
export interface JourneyThing {
  name: string;
  repo: string;
  places: JourneyPlace[];
}

/**
 * GET /api/todos/[id]/journey (AFK-1663): what a todo's journey line reads
 * beside the todo itself and its pane's reading. Its Do sessions, its
 * landings and where the Roadmap projects it starts. Where each thing
 * released its change touched has got to is a read of its own
 * (`/journey/released`), since Releases can take seconds on a chain.
 */
export interface TodoJourney {
  /** Its Do sessions: the first and the newest, when the first began and the newest was last heard from. */
  dos: { firstId: string; lastId: string; count: number; startedAt: string; lastAt: string | null } | null;
  /** Its landings that landed, newest first, each by id so a path can link its page (AFK-4951). */
  landings: { id: string; repo: string; sha: string; at: string; sessionId: string | null; pull?: boolean }[];
  /** Its Verify rounds, oldest first (AFK-1747): the Verifying or Verified step, and its popover. */
  verify: JourneyVerifyRound[];
  /** The landing its Do sleeps on, while it queues, runs or restarts its repo's runs (AFK-2292): the Landing and Proving steps. */
  landing?: JourneyLanding | null;
  /** Where the Roadmap projects an open todo starts, where it schedules it. */
  projectedStart: string | null;
  /** Where an open todo stands (`standingOf`, AFK-2011), what its Waits and Do steps word; null once closed. */
  standing?: Standing | null;
  /**
   * Whom it waits on, where that is a person's act (`journeyWhom`,
   * AFK-13961): a person, a group, or null where nobody is named or owns
   * the work; absent where it waits on no person, or from a release before.
   */
  whom?: Actor | Whom | null;
  /** Its product's Releases and Plan pages; `roadmapHref` keeps the Roadmap's name for tabs open across AFK-3592's install. */
  releasesHref: string;
  roadmapHref: string;
  /**
   * When what the standing and start were read from began (AFK-3494): the
   * kept Plan reading's start, or the look's own where it read none. A todo
   * pane holds the line until this is at or after an act's `writtenAt`.
   */
  readAt?: string;
}

/**
 * The landing a todo's Do sleeps on, as its journey says it (AFK-2292):
 * queued, with its place as its card counts it (`placeIn`, AFK-5129); running, at
 * its step since it began; or landed, its integration deploy being asked for.
 */
export type JourneyLanding =
  | { id: string; state: "queued"; repo: string; ahead: number }
  | { id: string; state: "running"; repo: string; step: string | null; since: string }
  | { id: string; state: "landed"; repo: string; sha: string }
  // A pull request open on GitHub (AFK-10415), by its number.
  | { id: string; state: "in_review"; repo: string; pull: number };

/**
 * GET /api/todos/[id]/journey/released (AFK-1663): each thing released in a
 * repo its change landed in, in Releases' order; null while Releases has no
 * reading in yet (AFK-2270), which the line paints as it does before the
 * answer arrives, and the server nudges once it is in.
 */
export interface TodoJourneyReleased {
  released: JourneyThing[] | null;
  /** Where `released` is null because Releases' first reading failed, when afk reads it again (AFK-8806). */
  retryAt?: string;
}
