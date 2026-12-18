/* ---------- the role pages' payloads ---------- */

import type { ToolCallView } from "./delivery-chains";
import type { RoleJob } from "./jobs";
import type { Exploration, PassKind } from "./sessions";

/**
 * What a role page's routes send it: the product manager's and ops manager's
 * sections, the role sessions and their docs. Moved out of the deck's slice
 * (AFK-5229).
 */

/**
 * What a role page's pass card and the demo card say while their due wake
 * waits for money (AFK-1948): "Waits for money: …", by pass, and for the
 * demo; absent or null where nothing due is held.
 */
export interface MoneyWaitPayload {
  passes: Partial<Record<PassKind, string>>;
}

/**
 * What the product manager did since the user last sat down with it
 * (AFK-381), as the store reads it — todo ids, resolved to refs by the
 * managers route. See `productManagerActivity`.
 */
export interface ProductManagerActivity {
  /**
   * What it placed on the Roadmap, or moved up it (`place_epic`, AFK-1190):
   * an epic, by where it put it. A todo's own line is `ready_todo`'s,
   * before the product manager placed epics.
   */
  placed: { epicId: string | null; todoId: string | null; where: "end" | "front" | "before" | null; at: string }[];
  /**
   * The rows it moved back, each with its why: an epic it moved later in the
   * order or out of it, or a row a person moved last that it landed an epic
   * ahead of (`name` is how the Roadmap named that row then). A milestone's
   * row carries its todo; `journey` marks a journey's row, which is always
   * this product's own.
   */
  movedBack: { epicId: string | null; todoId: string | null; journey: boolean; name: string | null; why: string; out: boolean; at: string }[];
  filed: { todoId: string; at: string }[];
  looseEnds: {
    /** The todo whose Do raised it. */
    todoId: string;
    question: string;
    answer: string | null;
    why: string | null;
    /** Answered `mine`: the product manager took it over, to file or decline. */
    taken: boolean;
    at: string;
  }[];
}

/**
 * Every switched-on role's sessions on one product (AFK-701), for the tab
 * strip's rings and each role tab's Sessions card: its sessions newest first,
 * each carrying `spendUsd`, and what its sessions' turns cost since local
 * midnight.
 */
export interface RoleSessionsPayload {
  /**
   * Each role's latest sessions, its live ones whatever their age, with the
   * token for older ones (`?role=&before=`) and how many it has in all
   * (AFK-724).
   */
  roles: { role: RoleJob; sessions: Exploration[]; more: string | null; total: number; todayUsd: number }[];
}

/** A role's own document, as its tab shows it. */
export interface RoleDoc {
  id: string;
  title: string;
  content: string;
  updatedAt: string;
  /** When the user accepted the body that stands — the Ops policy's alone (AFK-437); null on every other. */
  acceptedAt: string | null;
}

/** A todo as the place names it: enough for a chip and a line. */
export interface ManagerTodoLine {
  ref: string;
  title: string;
  at: string;
  /** Where it opens, for an epic's line; a todo's opens its page. */
  href?: string;
  /**
   * The product it is on, a todo's own or an epic's home, which the route's
   * cut reads (AFK-3786); absent where nothing names one, and such a line is
   * cut whole for anyone who doesn't see everything.
   */
  productId?: string;
  /**
   * Set on the one line a section says in place of the lines it cut: how many
   * there were. Its title is the count as `hiddenLine` words it, and it
   * names nothing else.
   */
  hidden?: number;
}

/**
 * Where a milestone on the roadmap's list stands (AFK-12522): reached (closed
 * done) and when, under way while any of its todos is on Activity, placed on
 * Plan, held under Not placed yet, iced, or waiting off Plan for work.
 */
export type RoadmapMilestoneStands =
  | { kind: "reached"; at: string }
  | { kind: "under_way" }
  | { kind: "placed" }
  | { kind: "not_placed" }
  | { kind: "iced" }
  | { kind: "waiting" };

/** A journey's standing as Journeys reads it (`JourneyStanding`'s kind). */
export type RoadmapJourneyStanding = "being_built" | "complete" | "waiting" | "accepted" | "changed" | "retired";

/** One row of the roadmap's list of milestones (AFK-12522), on the Roadmap card and What to place next. */
export interface RoadmapMilestone {
  ref: string;
  title: string;
  stands: RoadmapMilestoneStands;
  /** Its todos by status, as Plan's `RowCounts` bar draws them; null where no work is in it yet. */
  status: { done: number; proof: number; proofRunning: number; running: number; ready: number; waiting: number } | null;
  /** The standing of each journey its `Journey:` line names by ref, in Journeys' order. */
  journeys: RoadmapJourneyStanding[];
}

/**
 * The Managers tab's one read (AFK-381), beside the stage's own
 * (`StagePayload`): the product manager's Roadmap, and what it did since
 * the user last sat down with it. Whether it is live is not here: the Demo
 * card reads the deck, never the process (AFK-445).
 */
export interface ManagersPayload {
  roadmap: RoleDoc | null;
  /**
   * The product's milestones in the roadmap's order (AFK-12522), on the
   * product manager's tab alone; null on any other role's.
   */
  milestones: RoadmapMilestone[] | null;
  /**
   * Every other role switched on, with its own documents (AFK-374's
   * `role_job`), read-only — the tree excludes them, so until each role is
   * reshaped and joins the tab properly this is the one place they are seen.
   * A role's tab that names its role is sent that role's alone, and the
   * Roadmap only on the tabs that draw it (AFK-2566).
   */
  otherRoles: { role: RoleJob; docs: RoleDoc[] }[];
  /**
   * What the product manager did since; null on any other role's tab, which
   * asks for its own role (`?role=`, AFK-2566) and draws none of it.
   */
  since: {
    /** The user's last answer on a slide; null where they have never given one. */
    at: string | null;
    placed: (ManagerTodoLine & { where: "end" | "front" | "before" | null })[];
    movedBack: (ManagerTodoLine & { why: string; out: boolean })[];
    filed: ManagerTodoLine[];
    looseEnds: (ManagerTodoLine & {
      question: string;
      answer: string | null;
      why: string | null;
      taken: boolean;
    })[];
    /** The journeys a person's yes added or rewrote (AFK-12525): from the newest kick-off deck's slides, and any since `at`, newest first. */
    journeysAdded: ManagerTodoLine[];
  } | null;
}

/**
 * The Managers tab's ops section (AFK-441): the ops manager's Ops policy and
 * what is waiting on it, the release train, the register's expiries and
 * where the role woke, all read from what AFK-437, AFK-440 and AFK-498
 * already keep. Its own read (`/managers/ops`), since the train asks two
 * tiers' `/health` and the rest of the tab should not wait on them.
 */
export interface OpsSectionPayload {
  /** On a product another team runs, that team's name: its Working agreement is for them (AFK-14305). Absent on one afk runs. */
  team?: string;
  policy: {
    status: "none" | "unaccepted" | "no-schedule" | "accepted";
    acceptedAt: string | null;
    /** Lines of the `ops-schedule` block the parser could not read. */
    scheduleErrors: string[];
  };
  /**
   * What of the policy waits on the user now: its first draft, an Inbox
   * item (AFK-3547), by its key; or a write parked on the user's card,
   * only ever on the live ops manager while they are in its conversation.
   */
  waiting: { item: string | null; sessionId: string | null; href: string | null; action: string; title: string | null } | null;
  /**
   * Each write the user accepted, newest first. `migrated` is a stamp a
   * migration set (both Mandates, 2026-09-23), which no card passed.
   */
  accepted: {
    at: string;
    kind: "create" | "edit" | "move" | "migrated";
    sessionTitle: string | null;
    href: string | null;
  }[];
  train: {
    candidate: { build: string; source: "stg"; since: string } | null;
    soakMs: number | null;
    soakedAt: string | null;
    soaked: boolean;
    windows: string[];
    windowOpen: boolean;
    nextWindowAt: string | null;
    prodCommit: string | null;
    prodCarries: boolean | null;
    woken: boolean;
    why: string;
  };
  /** Declared tools' calls (AFK-991), newest first, refused and waiting ones included: production actions are tools now. */
  toolCalls: ToolCallView[];
  /** The expiry register: date-owed entries first, then dated ones, soonest first (AFK-1139). */
  expiries: {
    id: number;
    service: string;
    whatLapses: string;
    /** Null where the date is owed. */
    expiresAt: string | null;
    leadDaysInForce: number | null;
    wakeFrom: string | null;
    lapsed: boolean;
    due: boolean;
  }[];
  /** Where the ops manager stopped on the user — the measure the role is judged by. */
  wokeYou: { sessionId: string; title: string; line: string; at: string; href: string | null }[];
  rehearsal: {
    cadenceMs: number | null;
    last: { outcome: "passed" | "failed"; recordedAt: string; note: string } | null;
    owedAt: string | null;
  };
}
