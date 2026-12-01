import { prepareQuietly, type PgDb } from "./connection";
import type { HeldWake } from "../domain/delivery-chains";
import { findingStatements, newSpellSql, spellSetSql } from "./findings";

interface HeldRow {
  owner_id: string;
  job: string;
  holder: string;
  since: string;
  last_at: string;
  label: string;
  holder_status: string;
  at_rest: boolean;
  refusals: number | string;
  woken_role: string | null;
  woken_at: string | null;
}

const iso = (t: string | null) => (t ? new Date(t).toISOString() : null);

const toHeld = (r: HeldRow): HeldWake => ({
  ownerId: r.owner_id,
  job: r.job,
  holder: r.holder,
  since: iso(r.since)!,
  lastAt: iso(r.last_at)!,
  label: r.label,
  holderStatus: r.holder_status,
  atRest: r.at_rest,
  refusals: Number(r.refusals),
  wokenRole: r.woken_role,
  wokenAt: iso(r.woken_at),
});

/**
 * Whether the spell being upserted had gone quiet past its hold, two hours
 * (`READINGS.wake`): the refusal is a new spell.
 */
const NEW_SPELL = newSpellSql("wake")!;
/** A refusal mid-turn never starts a spell, past the hold or not. */
const SAME = "NOT excluded.at_rest";
/** A refusal at rest after one mid-turn starts a new spell, whatever the hold: a spell is one unbroken stretch at rest. */
const ANEW = "excluded.at_rest AND NOT held_wakes.at_rest";
/** `spellSetSql`'s own test for a new spell, from the same three, for the columns it doesn't set. */
const FRESH = `((${NEW_SPELL}) AND NOT (${SAME})) OR (${ANEW})`;

/**
 * A pass's spell lists each reason it met (AFK-9568): a refusal at rest that
 * carries the spell on adds its reason where the list lacks it. Any other
 * row keeps its holder's latest status.
 */
const STATUS = `CASE WHEN held_wakes.holder LIKE 'pass:%' AND excluded.at_rest AND NOT (${FRESH})
         AND position(', ' || excluded.holder_status || ', ' in ', ' || held_wakes.holder_status || ', ') = 0
       THEN held_wakes.holder_status || ', ' || excluded.holder_status
       WHEN held_wakes.holder LIKE 'pass:%' AND excluded.at_rest AND NOT (${FRESH}) THEN held_wakes.holder_status
       ELSE excluded.holder_status END`;

/** A held wake's key, as the reading's claim takes it. */
const keyOf = (h: Pick<HeldWake, "ownerId" | "job" | "holder">) => ({ owner_id: h.ownerId, job: h.job, holder: h.holder });

/**
 * Role wakes refused `already-live` (AFK-8391): what `logRefusal` in
 * `role-wakes.ts` notes at every refusal by a live holder, at rest or not,
 * kept by product, job and holder, so the held-wake check tells once per
 * spell (Verification standard rule 2.17). A scheduled pass's refusals are
 * kept under `pass:<kind>` in place of a session's id (AFK-9568,
 * `passSpellHolder`), whatever refused them, its `holder_status` the
 * reasons met. Its writes are quiet, as the
 * stall spells' are: a sweep refused every minute writes every minute, and
 * no screen reads them.
 */
export function makeHeldWakes(db: PgDb) {
  const found = findingStatements(db, "wake");
  // A refusal at rest back after its holder's spell went quiet two hours,
  // or after a refusal that found it mid-turn, starts a new spell, with a new
  // `since` and no stamp; sooner, it carries on. One mid-turn records the
  // holder's status and moves nothing else.
  const note = prepareQuietly(
    db,
    `INSERT INTO held_wakes (owner_id, job, holder, since, last_at, label, holder_status, at_rest, refusals)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
     ON CONFLICT (owner_id, job, holder) DO UPDATE SET
       ${spellSetSql("wake", SAME, ANEW)},
       refusals = CASE WHEN ${FRESH} THEN 1 WHEN excluded.at_rest THEN held_wakes.refusals + 1 ELSE held_wakes.refusals END,
       last_at = CASE WHEN excluded.at_rest THEN GREATEST(held_wakes.last_at, excluded.last_at) ELSE held_wakes.last_at END,
       label = CASE WHEN excluded.at_rest THEN excluded.label ELSE held_wakes.label END,
       holder_status = ${STATUS},
       at_rest = excluded.at_rest`,
  );
  const due = db.prepare(
    "SELECT * FROM held_wakes WHERE woken_at IS NULL AND at_rest AND last_at - since >= (?::double precision) * interval '1 millisecond' ORDER BY since, owner_id, job, holder",
  );
  return {
    /** A refused wake, into its holder's spell: a new one at rest where the spell had gone quiet two hours or the holder was mid-turn. */
    async noteHeldWake(h: { ownerId: string; job: string; holder: string; at: string; label: string; holderStatus: string; atRest: boolean }): Promise<void> {
      await note.run(h.ownerId, h.job, h.holder, h.at, h.at, h.label, h.holderStatus, h.atRest);
    },

    /** The spells never yet told whose latest refusal found the holder at rest and whose own refusals span `spanMs` or more, oldest first. */
    async dueHeldWakes(spanMs: number): Promise<HeldWake[]> {
      return ((await due.all(spanMs)) as HeldRow[]).map(toHeld);
    },

    /** Stamp these spells told to `role` at `at`, where never told: those claimed. */
    async claimHeldWakes(held: Pick<HeldWake, "ownerId" | "job" | "holder">[], role: string, at: string): Promise<HeldWake[]> {
      return ((await found.claim(held.map(keyOf), role, at)) as HeldRow[]).map(toHeld);
    },

    /** Take that claim's stamps off again: the words never arrived. */
    async unclaimHeldWakes(held: Pick<HeldWake, "ownerId" | "job" | "holder">[], role: string, at: string): Promise<void> {
      await found.unclaim(held.map(keyOf), role, at);
    },

    /** Spells whose last refusal came before `beforeIso`, each past its hold. */
    async pruneHeldWakes(beforeIso: string): Promise<void> {
      await found.prune(beforeIso);
    },
  };
}

export type HeldWakes = ReturnType<typeof makeHeldWakes>;
