import type { ReadingName } from "./domain/delivery-chains";
import type { RoleJob } from "./domain/jobs";
export type { ReadingName } from "./domain/delivery-chains";
import type { PlatformText } from "./domain/platform-text";
import { log } from "./log";
import type { ToldEvent } from "./domain/told-events";

/**
 * Findings told once to their owner (AFK-2562): the one lifecycle the seven
 * readings that keep a condition and tell its owner share — the route check,
 * board size, stalls, landing speed, accessibility, browser errors and held
 * role wakes (AFK-8391). Each reading declares
 * here its hold, its register row, its wake's label and its door key; this
 * module owns telling once and the owner, and `store/findings.ts` the
 * statements each reading's own table is written with: a finding's spell
 * under its hold, the claim, the unclaim, the clear and the prune.
 *
 * Telling once is one protocol: the untold findings are read and claimed in
 * `say`, as the words are about to go, so a run held for a turn end names
 * what stands then and a later reading never tells the same findings while
 * a wake is in flight; the door's `untell` puts back what the latest `say`
 * claimed wherever the words never arrive, a woken session that never came
 * up included (AFK-2569). Each reading keeps its own reading and its rule-2.17
 * key. Landing speed alone also tells a told finding again (AFK-3287): its
 * table declares `retell` in `store/findings.ts`, its claim takes a flag told
 * a day ago whose last day is still past, and its unclaim puts that tell back.
 */

/** The Quality register's rows. */
export type RegisterRow = "Q1" | "Q2" | "Q3" | "Q4" | "Q5" | "Q6" | "Q7" | "Q8" | "Q9";

/** Whose a finding is: a register row, or landing speed's, which no row holds. */
export type FindingOwner = RegisterRow | "landings";

/**
 * Who is told of each row's findings, in order: the register's Owner column
 * first, then whoever stands in, stopping at a seat the reading's tool and
 * wake don't reach. Q8's read and wake reach only the UX manager and the tech
 * lead (`read_accessibility_check`, `A11Y_WAKE_TASK`), so Q8 stops there.
 * Landing speed is the tech lead's, as the lander's figures are.
 */
const OWNERS: Record<FindingOwner, readonly RoleJob[]> = {
  Q1: ["tech_lead", "ops_manager"],
  Q2: ["tech_lead", "ops_manager"],
  Q3: ["tech_lead", "ops_manager"],
  Q4: ["ops_manager"],
  Q5: ["ops_manager"],
  Q6: ["ops_manager"],
  Q7: ["ops_manager"],
  Q8: ["ux_manager", "tech_lead"],
  Q9: ["tech_lead", "ops_manager"],
  landings: ["tech_lead", "ops_manager"],
};

/** Every role that can be told of a row's findings, in its order. */
export const ownersOf = (row: FindingOwner): readonly RoleJob[] => OWNERS[row];

/**
 * The register's owner of a row's findings (AFK-2562): the first of its
 * owners that is on, or null where none is, and then nobody is told and its
 * Worth a look row links to the product.
 */
export function registerOwner(row: FindingOwner, rolesOn: readonly RoleJob[]): RoleJob | null {
  return OWNERS[row].find((r) => rolesOn.includes(r)) ?? null;
}

/** Who a finding is dealt with by: whom it told, else whom it would tell now. */
export function findingOwner(told: string | null, row: FindingOwner, rolesOn: readonly RoleJob[]): RoleJob | null {
  return (told as RoleJob | null) ?? registerOwner(row, rolesOn);
}

/**
 * How long a finding stays cleared before it is new again, and told again
 * (Verification standard rule 2.17): `cleared` counts from its clear, `quiet`
 * from its last sighting, for a finding that never clears; `install` is a
 * reading keyed by install, where only what an install newly broke is new.
 */
export type Hold = { after: "cleared" | "quiet"; hours: number } | { after: "install" };

/** What a reading declares. */
export interface Reading {
  /** The wake's label, as the role's page lists its sessions. */
  label: string;
  /** The door's key, by role, so a run held for a finishing session is kept once. */
  key: string;
  hold: Hold;
  /** Whose its findings are: one row, or each finding's own (`route`). */
  owner: FindingOwner | "per finding";
  /** The wake whose words it says, as `WAKE_HEARERS` names it. */
  wake: string;
  /** The tool its owner reads it with. */
  tool: string;
}

export const READINGS = {
  /**
   * A route row back an hour or more after it cleared is a new spell (AFK-2138):
   * an hour is the readings' grain, and outlasts the board's load bursts.
   */
  route: { label: "Route", key: "route-check", hold: { after: "cleared", hours: 1 }, owner: "per finding", wake: "ROUTE_WAKE_TASK", tool: "read_route_readings" },
  /**
   * A count back past `REAL` a week after it cleared is new (AFK-2562): the
   * counts move with the day's and the week's work, so a week outlasts their
   * swing and a count hovering at `REAL` tells once; back after a week under
   * it, the board has moved, and the tech lead weighs `REAL` afresh.
   */
  board: { label: "Board size", key: "board-size", hold: { after: "cleared", hours: 7 * 24 }, owner: "Q3", wake: "boardOutgrownTask", tool: "query_history" },
  /**
   * A stall after its holder went quiet for two hours starts a new spell
   * (AFK-2295): an hourly clock that stalls at every pass stays one spell (its
   * passes fell 52 to 65 minutes apart on 23 Oct 2026).
   */
  stall: { label: "Stall", key: "stall-check", hold: { after: "quiet", hours: 2 }, owner: "Q1", wake: "STALL_WAKE_TASK", tool: "read_route_readings" },
  /**
   * A landing flag back a day after it cleared is new (AFK-2359): weekly
   * medians read hourly move slowly, so a day absorbs a reading that crosses
   * its line, or its 10-run floor, back and forth.
   */
  landing: { label: "Landing speed", key: "landing-speed", hold: { after: "cleared", hours: 24 }, owner: "landings", wake: "landingSpeedTask", tool: "read_landing_speed" },
  /**
   * Keyed by install (AFK-2045): an install's check tells once, of what it
   * broke that the last install's didn't, so nothing clears or comes back.
   */
  a11y: { label: "Accessibility", key: "a11y-check", hold: { after: "install" }, owner: "Q8", wake: "a11yWords", tool: "read_accessibility_check" },
  /**
   * Keyed by install (AFK-2873): an install's people's page breaks are told
   * once, whether its share falls back under the target and passes it again,
   * since what each install does to people's pages is its own finding
   * (rule 2.17: a Q5 row is new under each install).
   */
  browser: { label: "Browser errors", key: "browser-check", hold: { after: "install" }, owner: "Q5", wake: "BROWSER_WAKE_TASK", tool: "read_browser_errors" },
  /**
   * A role's wakes refused by one holder after two quiet hours start a new
   * spell (AFK-8391), as a stall's do: an hourly wake held all day stays one
   * spell, and the hub log's `role-wakes` lines, read with `read_hub_log`,
   * name each refusal.
   */
  wake: { label: "Held wake", key: "held-wake-check", hold: { after: "quiet", hours: 2 }, owner: "Q7", wake: "HELD_WAKE_TASK", tool: "read_hub_log" },
} as const satisfies Record<ReadingName, Reading>;

/** A reading's words, as the door says them. */
export interface Said {
  message: PlatformText;
  event: { type: string; payload: unknown };
}

/** A told-once reading's claim, by its role and time, as `ToldStamp` (`told-stamp.ts`) carries it on its words' event (AFK-5305). */
export type FindingStamp = { kind: "finding"; reading: ReadingName; role: string; at: string };

/** Words whose event carries a stamp: one of the types the lost-tells sweep reads (AFK-5650). */
export type ToldSaid = Said & { event: { type: ToldEvent } };

/** What the words came to: a message, a wake, held for the turn end, or nothing. */
export type Told = "told" | "woke" | "held" | "refused" | "dropped";

/**
 * Words to a product's role through the one door (`SessionManager.tell`):
 * `say` is asked for them once it is known they go somewhere, and `untell`
 * runs wherever they never arrive.
 */
export type FindingTell = (productId: string, job: RoleJob, say: () => Promise<Said | null>, untell: () => Promise<void>) => Promise<Told>;

/**
 * As much of the one door (`RoleWakes.tell` in `role-wakes.ts`) as a reading
 * uses, declared here so this module, which the door's sweeps import, takes no
 * type from above it (AFK-5216).
 */
export interface TellDoor {
  tell(
    to: { roleOf: { productId: string; job: RoleJob } },
    say: () => Promise<Said | null>,
    opts: {
      key: string;
      ifAway: "wake";
      wake: { label: string; attended: boolean };
      untell: () => Promise<void>;
      settled: (r: { refused: string } | { told: unknown } | { woke: unknown } | { dropped: string }) => Promise<void>;
    },
  ): Promise<{ told: unknown } | { held: unknown } | { woke: unknown } | { refused: string } | { dropped: string }>;
}

/** A reading's words through `manager`'s door, waking the owner where it is away. */
export function findingTell(manager: TellDoor, reading: ReadingName): FindingTell {
  const { label, key } = READINGS[reading];
  return async (productId, job, say, untell) => {
    const r = await manager.tell({ roleOf: { productId, job } }, async () => await say(), {
      key: `${key}:${job}`,
      ifAway: "wake",
      wake: { label, attended: false },
      untell,
      settled: async (r) => {
        if ("refused" in r) log.info("findings", `the ${label.toLowerCase()} reading could not reach ${job} on ${productId}: ${r.refused}; the next reading tries again`);
      },
    });
    return "told" in r ? "told" : "woke" in r ? "woke" : "held" in r ? "held" : "refused" in r ? "refused" : "dropped";
  };
}

/** How one reading tells one owner its untold findings. */
export interface TellOnce<F> {
  /** Which reading's findings: named on the stamp its words carry (AFK-5305). */
  reading: ReadingName;
  /** The findings standing and untold for this owner now. */
  due: () => Promise<F[]>;
  /** Stamp them told to `role` at `at`, where still standing and untold: those claimed. */
  claim: (due: F[], role: RoleJob, at: string) => Promise<F[]>;
  /** Take that claim's stamps off, where they are still that claim's. */
  unclaim: (claimed: F[], role: RoleJob, at: string) => Promise<void>;
  /** Its words, on an event the lost-tells sweep reads (AFK-5650). */
  words: (claimed: F[]) => ToldSaid | Promise<ToldSaid>;
}

/**
 * Tell `role` once of every finding of theirs not yet told (AFK-2562): read
 * and claimed in `say`, put back in `untell` where the latest claim's stamps
 * still stand. How many it told, or woke with; none where held for a turn
 * end, which claims as the turn ends.
 */
export async function tellOnce<F>(tell: FindingTell, productId: string, role: RoleJob, o: TellOnce<F>): Promise<number> {
  const said: { claim: { found: F[]; at: string } | null } = { claim: null };
  const result = await tell(
    productId,
    role,
    async () => {
      said.claim = null;
      const due = await o.due();
      if (due.length === 0) return null;
      const at = new Date().toISOString();
      const found = await o.claim(due, role, at);
      if (found.length === 0) return null;
      said.claim = { found, at };
      // The claim rides on the event, so a restart that takes the session before its first turn puts it back (AFK-5305).
      const words = await o.words(found);
      const told: FindingStamp = { kind: "finding", reading: o.reading, role, at };
      // As `withStamp` builds it, which this module, loaded by the store, can't import at run time.
      return { ...words, event: { type: words.event.type, payload: { ...(words.event.payload as object), told } } };
    },
    async () => {
      const claim = said.claim;
      said.claim = null;
      if (claim) await o.unclaim(claim.found, role, claim.at);
    },
  );
  return (result === "told" || result === "woke") && said.claim ? said.claim.found.length : 0;
}
