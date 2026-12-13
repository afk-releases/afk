import type { ProbeSpec } from "./cells/types";

/**
 * The Ops policy's numbers as `ops-schedule.ts` parses them, with the
 * delivery rules and promotion windows it parses with, declared below all
 * three so the delivery gate, its window and the wakes take them without
 * reaching above themselves (AFK-5216).
 */

export interface OpsSchedule {
  /** The default soak: how long a version runs on the step before, where that step has no `soak:` line of its own. */
  soakMs: number | null;
  /** The soaks keyed by the target a candidate soaks on (AFK-5515): what must happen there, with a time floor. */
  soaks: SoakLine[];
  /** How long after a delivery to a step its next delivery waits, where a chain step names the watch gate (AFK-1002). */
  watchMs: number | null;
  windows: PromotionWindow[];
  expiryLeadDays: number | null;
  rehearsalMs: number | null;
  stgHealth: string | null;
  prodHealth: string | null;
  /** The production actions the policy names, by run name: read, and gating nothing since declared tools (AFK-991). */
  prodActions: string[];
  /** The delivery targets the policy names, each with who may start a delivery to it and whether the user is asked first (AFK-636). */
  deliveries: DeliveryRule[];
  /** The URLs probed for each delivery target, as the policy names them (AFK-1753). */
  probes: ProbeLine[];
  /** The delivery targets afk rolls back by itself on a breach in their watch (AFK-5511). */
  rollbacks: string[];
  /** The places the product serves people from, as the policy names them (AFK-2876). */
  serves: string[];
  /** Whether the policy says `serves: none`: the product serves nobody. */
  servesNone: boolean;
}

/**
 * A `soak: <target> <floor>[, rounds N][, load N][, restarts N with <tool>]`
 * line (AFK-5515, part 5 of AFK-5244's plan): what must happen on `target`,
 * the place a candidate soaks on, before the step after it takes the
 * candidate. The floor is how long it soaks at least; the counts are the
 * journey rounds that passed there, the load its product's load command
 * reported, and the restarts afk made it carry with the declared tool named.
 * Its readings (targets, probes, memory, crashes, stalls) are always read.
 */
export interface SoakLine {
  target: string;
  floorMs: number;
  rounds: number | null;
  load: number | null;
  restarts: { count: number; tool: string } | null;
  /**
   * How many times afk soaks a candidate again once its readings crossed the
   * register's targets (`again 0` or `again 1`, AFK-12235); absent where the
   * line doesn't say, which allows one (`againAllowed` in soak.ts).
   */
  again?: 0 | 1;
  /**
   * Whether the place builds a release of the candidate in its own cell,
   * under the cell agent the candidate brought, and the soak reads it
   * (`build`, AFK-12618); absent where the line doesn't name it.
   */
  build?: true;
  /**
   * Whether the place runs afk's own setup as a check pod in its own cell,
   * under the cell agent the candidate brought, and the soak reads it
   * (`setup`, AFK-14021); absent where the line doesn't name it.
   */
  setup?: true;
  /**
   * The place's declared maintenance windows (`maintenance Sun 12:00 4h`,
   * AFK-12236), in UTC, each weekly; absent where the line names none. A
   * reading kept in an hour a window overlaps counts for nothing, and the
   * floor counts only time outside them (`soak-windows.ts`).
   */
  maintenance?: MaintenanceWindow[];
  /** The line's value as written, for a reader. */
  text: string;
}

/** One weekly maintenance window of a place, in UTC (AFK-12236). */
export interface MaintenanceWindow {
  /** The day it starts on, 0 for Sunday to 6 for Saturday, as `Date.getUTCDay` counts. */
  day: number;
  /** When it starts, in minutes from 00:00 UTC. */
  minute: number;
  hours: number;
  /** The clause as a line names it: `Sun 12:00 4h`. */
  text: string;
}

export interface ProbeLine {
  target: string;
  /** The URL a bare GET reads, or the key a line in another form is kept under (`HEAD https://x/ 200`, `grpcs://h:443/svc`, `tcp://h:5432`). */
  url: string;
  /** How a line in a form other than a bare GET is probed (AFK-4639); absent for a bare GET. */
  probe?: ProbeSpec;
}

/**
 * What an accepted Ops policy's `deliver:` line allows (AFK-636): who may start
 * a delivery to a target, and whether the user is asked first.
 */
export interface DeliveryRule {
  target: string;
  /** Session jobs, as `sessions.job` reads: `do`, `ops_manager`, `product_manager`… */
  jobs: string[];
  /** Every delivery to it waits on the user's card. */
  ask: boolean;
  /** A delivery whose change set has a destructive item (a delete, a replace) waits on the user's card; the rest proceed. */
  askDestructive: boolean;
  /**
   * `ask-data` (AFK-9439): a delete of something that holds data waits on the
   * user's card; a destroy, a Delivery danger or a restart of a data store
   * proven on the staging step before asks nobody, and one unproven waits on
   * the card as under `askDestructive`. Absent where the line doesn't say it.
   * From AFK-9443 an unproven Delivery danger takes the Security lead's
   * verdict instead, and an unproven destroy or restart afk asks for the ops
   * manager's. On a staging step, which holds fixtures alone, a destroy and a
   * data delete ask nobody (AFK-9875).
   */
  askData?: boolean;
  /**
   * `ask-security` (AFK-9443): every delivery takes the Security lead's
   * verdict in place of the user's card, but a delete of something that holds
   * data, which still waits on the card. For a target no staging step proves,
   * as `hub-bootstrap`. Absent where the line doesn't say it.
   */
  askSecurity?: boolean;
  text: string;
}

export interface PromotionWindow {
  /** Days it opens on, 0 = Sunday … 6 = Saturday. */
  days: number[];
  /** Minutes past local midnight it opens and closes. */
  start: number;
  end: number;
  timeZone: string;
  /** The line as written, for a reader. */
  text: string;
}
