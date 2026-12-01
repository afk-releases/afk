import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";
import type { KillSwitchAct, KillSwitchStep } from "../domain/delivery-chains";

interface ActRow {
  id: string;
  act: "engage" | "release";
  drill: boolean;
  at: string | Date;
  person_id: string | null;
  person_name: string;
  why: string;
  steps: string | null;
  enforced_at: string | Date | null;
}

const iso = (v: string | Date | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : v);

function actOf(r: ActRow): KillSwitchAct {
  let steps: KillSwitchStep[] = [];
  try {
    steps = r.steps ? (JSON.parse(r.steps) as KillSwitchStep[]) : [];
  } catch {
    // Unreadable timings read as none.
  }
  return {
    id: r.id,
    act: r.act,
    drill: r.drill,
    at: iso(r.at)!,
    person: r.person_id ? { id: r.person_id, name: r.person_name } : null,
    personName: r.person_name,
    why: r.why,
    steps,
    enforcedAt: iso(r.enforced_at),
  };
}

/**
 * The kill switch's record (AFK-1062): every engagement and release, newest
 * last. Engaged is the newest row being an engagement; `kill-switch.ts`
 * decides what that stops.
 */
export function makeKillSwitch(db: PgDb) {
  const latest = db.prepare("SELECT * FROM kill_switch_acts ORDER BY seq DESC LIMIT 1");
  // Only one act of each kind in a row: an engagement where the switch is
  // released, a release where it's engaged, in one statement so two people
  // pressing at once can't both win.
  const insert = db.prepare(
    `INSERT INTO kill_switch_acts (id, act, drill, at, person_id, person_name, why)
     SELECT ?, ?, ?, statement_timestamp(), ?, ?, ?
     WHERE COALESCE((SELECT act FROM kill_switch_acts ORDER BY seq DESC LIMIT 1), 'release') <> ?`,
  );
  const get = db.prepare("SELECT * FROM kill_switch_acts WHERE id = ?");
  const list = db.prepare("SELECT * FROM kill_switch_acts ORDER BY seq DESC LIMIT ?");
  const setSteps = db.prepare("UPDATE kill_switch_acts SET steps = ?, enforced_at = COALESCE(enforced_at, statement_timestamp()) WHERE id = ?");

  return {
    /** The newest act, or null where the switch has never been touched. Cached until the table is written. */
    async latestKillSwitchAct(): Promise<KillSwitchAct | null> {
      return db.cached(["kill_switch_acts"], "kill-switch:latest", async () => {
        const r = (await latest.get()) as ActRow | undefined;
        return r ? actOf(r) : null;
      });
    },

    /**
     * Record an engagement or a release, stamped now. Null where the switch
     * already stands that way: engaged twice, or released when it isn't
     * engaged.
     */
    async recordKillSwitchAct(a: { act: "engage" | "release"; drill?: boolean; person: { id: string; name: string } | null; personName?: string; why: string }): Promise<KillSwitchAct | null> {
      const id = randomUUID();
      const name = a.personName ?? a.person?.name ?? "";
      const done = await insert.run(id, a.act, a.drill ?? false, a.person?.id ?? null, name, a.why, a.act);
      if (done.changes === 0) return null;
      return actOf((await get.get(id)) as ActRow);
    },

    /** An engagement's timings, as the server that carried it out measured them. */
    async setKillSwitchSteps(id: string, steps: KillSwitchStep[]): Promise<void> {
      await setSteps.run(JSON.stringify(steps), id);
    },

    async getKillSwitchAct(id: string): Promise<KillSwitchAct | null> {
      const r = (await get.get(id)) as ActRow | undefined;
      return r ? actOf(r) : null;
    },

    /** The record, newest first. */
    async listKillSwitchActs(limit = 50): Promise<KillSwitchAct[]> {
      return ((await list.all(Math.max(1, Math.min(limit, 1000)))) as ActRow[]).map(actOf);
    },
  };
}
